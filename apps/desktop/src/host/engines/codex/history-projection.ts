/**
 * Pure projection of a Codex `thread/read` result into core `HistoryItem[]`
 * (cut §2(e)/§3.6). AnyCode NEVER persists a Codex transcript itself
 * — the native thread is the single source of truth for text/file history,
 * merged with AnyCode's own narrow command shadow log (cut §2(e): native
 * `thread/read` never persists `commandExecution` items, not even successful
 * ones — L4). This function is the ENTIRE hydration path: called once per
 * host boot on the resume path, before any new turn, its output feeding
 * `Session({bootHistory})` exactly like core's own persisted-history
 * hydration (zero new wire — `WireHistoryItem`/`session_history` are
 * unchanged, cut §3.6).
 *
 * `CodexThreadRead` is a deliberately NARROW, duck-typed slice of the live
 * `thread/read`/`thread/resume` result (evidenced shape: W0 `resume-read.jsonl`
 * — `result.thread.turns[].items[]`) — only the fields this projection reads,
 * not the full generated schema; unknown/extra fields on a real response are
 * ignored, never rejected (fail-soft: a schema addition upstream must not
 * break resume hydration).
 *
 * Merge (cut §2(e), errata W6): the two sources are DISJOINT by protocol —
 * native `thread/read` yields ONLY `NATIVE_PERSISTED` types
 * (`userMessage|agentMessage|fileChange` — live-probe-evidenced against
 * codex-cli 0.144.3, never `reasoning`/`commandExecution`, not even a
 * successful command); the shadow log holds ONLY `commandExecution`. Because
 * `thread/read` silently DROPS every non-persisted live item (most
 * importantly `reasoning`), the native side and the live stream the shadow
 * writer observed do NOT share one coordinate space — a shadow row's anchor
 * must be expressed in NATIVE-side coordinates, not live-stream coordinates,
 * or the interleave drifts by however many dropped items preceded it.
 *
 * `turnOrdinal` is the turn's own 0-based index in `thread.turns[]`.
 * `positionInTurn` means "insert this row BEFORE `native[positionInTurn]`" —
 * it is the count of NATIVE-PERSISTED live completions observed before the
 * command completed (codex-engine.ts's `nativeVisibleCompleted`), which is
 * exactly the native array's own indexing since native items are the ones
 * `thread/read` kept, in their own relative completion order. `seqInTurn` is
 * the row's raw live-completion-order tiebreaker (every `item/completed` of
 * the turn, dropped items included) — it disambiguates two shadow rows that
 * share one `positionInTurn` (e.g. two commands between the same pair of
 * native items) and seeds the shadow item's HistoryItem id.
 *
 * Reconstruction (`mergeTurnItems`): sort shadow rows by
 * `(positionInTurn, seqInTurn)`. Walk native index `i = 0..native.length-1`;
 * before emitting `native[i]`, emit every not-yet-emitted shadow row whose
 * `positionInTurn <= i` (`<=`, not `==` — a row anchored at or before the
 * earliest slot is still surfaced there rather than silently deferred by a
 * data-consistency edge case). After the walk, emit every remaining shadow
 * row (one anchored at or past `native.length`, e.g. a turn's last item was a
 * command). Nothing is ever dropped.
 *
 * A shadow row can also anchor to a `turnOrdinal` `thread/read` returned NO
 * turn for at all (distinct from the above — that is a row anchored past the
 * END of a turn that exists; this is a row whose whole turn does not, e.g. a
 * resume window narrower than the shadow log's own history) — `W7 HIGH-3`:
 * these are likewise never dropped, appended by `projectCodexHistory` as a
 * deterministic tail after every real turn, sorted by
 * `(turnOrdinal, positionInTurn, seqInTurn)`, each projected via
 * `projectShadowCommand` with a synthetic turn id
 * (`` `${thread.id}:orphan-turn-${turnOrdinal}` ``) so it can never collide
 * with a real (server-opaque) native turn id.
 *
 * Mapping rules (cut §3.6):
 *  - `userMessage`/`agentMessage` text projects verbatim into a user/assistant
 *    `ChatMessage`. A `userMessage` content part that is not `{type:"text"}`
 *    (e.g. an image sent by another client — Codex sessions started by
 *    AnyCode itself attach images as data URLs) is never
 *    silently dropped: it degrades to a bracketed placeholder carrying its
 *    type and, for non-inline URLs, its `url`/`path` reference. Supported
 *    inline image data URLs are restored as `ChatMessage.images`, so the UI
 *    can show them without ever rendering their base64 payload as text.
 *  - `commandExecution`/`fileChange` outcomes project into the EXISTING
 *    assistant `tool_call` + `tool` `tool_result` HistoryItem pair (the same
 *    Bash/Write vocabulary `event-translator.ts`'s live `projectTool` uses —
 *    kept independent here since this module runs cold, over persisted turns,
 *    not a live notification stream). A shadow-sourced `commandExecution` has
 *    no persisted status string (only `exitCode`, cut §2(e) schema); its
 *    outcome degrades to `success`/`error` from the exit code, or `cancelled`
 *    when no exit code was ever recorded (declined/interrupted before
 *    completion) — a documented coarser fidelity than the live path, which
 *    still distinguishes `denied` in real time (event-translator.ts).
 *  - `reasoning` items project to NOTHING (no block, no placeholder, summary
 *    or not): live Codex hides reasoning entirely (event-translator.ts
 *    `EXCLUDED_ITEM_TYPES`), so resume must match. `plan` items surface their
 *    own text rather than degrading to a bare type label.
 *  - Every other item type has no HistoryItem counterpart in core's
 *    `ChatMessage` union — it degrades to a deterministic formatted text
 *    block ("acceptable degradation, pinned by a golden test")
 *    rather than being silently dropped.
 *  - The result is capped to the last `maxItems` (200 in production, cut
 *    §2(e)); when truncated, a leading marker item is prepended. When the
 *    caller reports the shadow log has no rows for this thread at all
 *    (`shadowMissing`, cut §2(e) degradation (a): a pre-slice or
 *    foreign-client thread), a second leading marker documents that command
 *    output from before this slice is not retained.
 */

import type { ChatMessage, HistoryItem, ImageAttachment, ToolCallStatus, ToolResultPresentation } from "@anycode/core";

/**
 * One native turn item, duck-typed and structurally flat (mirrors
 * event-translator.ts's `record()`/manual-field-check convention for this
 * same external-JSON boundary, rather than a strict discriminated union —
 * `type` is a plain `string` because an unknown/future native item type must
 * degrade gracefully, not fail to compile). Every field beyond `type`/`id` is
 * specific to one native item `type` and simply absent on every other kind.
 */
export interface CodexThreadReadItem {
  type: string;
  id: string;
  /**
   * `userMessage`: array of content parts `{type, text?, url?, path?}` (a
   * non-`text` part is an image/localImage/… sent by another client). `reasoning`:
   * array of plain summary strings (schema `ReasoningThreadItem.content`). The two
   * shapes never coexist on the same item — narrowed per `item.type` at each read site.
   */
  content?: unknown;
  /** `agentMessage` | `plan`. */
  text?: string | null;
  /** `commandExecution` only. */
  command?: string | null;
  /** `commandExecution` only. */
  cwd?: string | null;
  /** `commandExecution` | `fileChange`. */
  status?: string | null;
  /** `commandExecution` | `fileChange`. */
  aggregatedOutput?: string | null;
  /** `fileChange` only. */
  changes?: Array<{ path?: string | null; diff?: string | null }> | null;
  /** `reasoning` only. */
  summary?: string[] | null;
  /** `dynamicToolCall` only (Codex app-server v2 schema). */
  arguments?: unknown;
  /** `dynamicToolCall` only. */
  tool?: string;
  /** `dynamicToolCall` only. */
  success?: boolean | null;
  /** `dynamicToolCall` only. */
  contentItems?: unknown;
}

export interface CodexThreadReadTurn {
  id: string;
  items?: CodexThreadReadItem[] | null;
  /** Unix EPOCH SECONDS (W0-evidenced field name/unit — NOT milliseconds); used as every item's best-effort createdAt anchor. */
  startedAt?: number | null;
}

/** Narrow, duck-typed slice of the live `thread/read`/`thread/resume` result (W0 `resume-read.jsonl`). */
export interface CodexThreadRead {
  thread: {
    id: string;
    turns?: CodexThreadReadTurn[] | null;
  };
}

/**
 * Native `thread/read` item types established by earlier live probes and the
 * Codex 0.160 v2 protocol schema. `reasoning` is deliberately absent; older
 * commandExecution persistence was absent in 0.144.3, while newer releases
 * may persist it. Dynamic tools are explicitly persisted by the schema and
 * project the supported AnyCode Agent bridge call; unknown dynamic tool names
 * still take the graceful fallback path. A future item type must be evidenced
 * before being treated as native.
 * Single source of truth for BOTH the writer (codex-engine.ts, which counts
 * completions against this set) and the merge below (which anchors shadow
 * rows in the same set's index space) — the coordinate-space drift this
 * fixes was exactly two independent copies of this list disagreeing.
 */
export const NATIVE_PERSISTED: ReadonlySet<string> = new Set(["userMessage", "agentMessage", "fileChange", "dynamicToolCall"]);

/**
 * One `commandExecution` completion recorded by the host's live writer (cut
 * §2(e)/§3.6, codex-engine.ts) — the shadow log's sole content, by
 * construction limited to commands. Newer Codex also persists commands;
 * matching native IDs win during reconstruction.
 */
export interface ShadowCommandItem {
  /** Stable live item id, retained for deduplication when newer Codex persists commands natively. */
  itemId?: string;
  turnOrdinal: number;
  /** Insert BEFORE `native[positionInTurn]` — a count of NATIVE_PERSISTED completions, not of all live completions. */
  positionInTurn: number;
  /** Raw live-completion-order tiebreaker (every `item/completed` of the turn) — disambiguates same-`positionInTurn` rows and seeds the shadow HistoryItem id. */
  seqInTurn: number;
  command: string;
  cwd?: string;
  exitCode?: number;
  outputHead?: string;
}

export interface ProjectCodexHistoryOptions {
  nativeTurnIds?: boolean;
  maxItems: number;
  /** Durable AnyCode-only result metadata, keyed by the native dynamic tool call id. */
  agentPresentations?: ReadonlyMap<string, ToolResultPresentation>;
  /**
   * True when the shadow log has NO rows for this thread at all — a
   * pre-slice or foreign-client thread, not "this thread never ran a
   * command" (cut §2(e) degradation (a) — the fallback, not the main path):
   * a leading marker is projected so a real loss of command output is never
   * silent.
   */
  shadowMissing?: boolean;
  /** The caller already loaded less than the whole history: mark it even when the cap drops nothing. */
  truncated?: boolean;
}

const TRUNCATION_MARKER_TEXT = "… earlier history truncated (native thread retains full history)";
/** Used instead of TRUNCATION_MARKER_TEXT when the cap (W8 MEDIUM-2) drops at least one shadow-sourced item — "native thread retains full history" would be a lie for command output, which only ever lived in AnyCode's own shadow log. */
const COMMAND_OUTPUT_TRUNCATED_MARKER_TEXT =
  "… earlier history truncated (some command output was discarded and is not retained by Codex)";
const SHADOW_MISSING_MARKER_TEXT = "command output from earlier sessions is not retained by Codex";

function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" ? (value as Record<string, unknown>) : null;
}

const DATA_IMAGE_URL = /^data:(image\/(?:png|jpeg|gif|webp));base64,([A-Za-z0-9+/]+={0,2})$/;

/** Converts a supported Codex inline image URL back into AnyCode's attachment envelope. */
function imageFromDataUrl(value: unknown): ImageAttachment | null {
  if (typeof value !== "string") return null;
  const match = DATA_IMAGE_URL.exec(value);
  if (!match) return null;
  const mediaType = match[1] as ImageAttachment["mediaType"];
  const data = match[2];
  return data === undefined ? null : { mediaType, data };
}

/** A `userMessage` content part's text, or a bracketed placeholder for a non-text part (image/localImage/…) — never silently dropped. */
function partText(part: Record<string, unknown>): string {
  if (typeof part.text === "string") return part.text;
  const type = typeof part.type === "string" ? part.type : "unknown";
  const reference = typeof part.url === "string" ? part.url : typeof part.path === "string" ? part.path : undefined;
  // A valid inline image is restored separately in `images`; malformed or
  // unsupported data URLs still receive an honest compact placeholder.
  if (reference?.startsWith("data:")) return `[${type} attached]`;
  return `[${type}${reference !== undefined ? `: ${reference}` : ""}]`;
}

function userMessageContent(item: CodexThreadReadItem): { text: string; images: ImageAttachment[] } {
  const parts = Array.isArray(item.content) ? item.content : [];
  const images: ImageAttachment[] = [];
  const text = parts
    .map((part) => {
      const value = record(part) ?? {};
      const image = imageFromDataUrl(value.url);
      if (image !== null) {
        images.push(image);
        return "";
      }
      return partText(value);
    })
    .join("");
  return { text, images };
}

function statusFor(itemStatus: string | null | undefined): ToolCallStatus {
  if (itemStatus === "completed") return "success";
  // The user's own deny must never read as a malfunction (C0 review Medium).
  if (itemStatus === "declined") return "denied";
  if (itemStatus === "cancelled" || itemStatus === "interrupted") return "cancelled";
  return "error";
}

/** Shadow rows carry no persisted status string (cut §2(e) schema) — only `exitCode`; a documented coarser fidelity than the live path. */
function shadowStatusFor(exitCode: number | undefined): ToolCallStatus {
  if (exitCode === undefined) return "cancelled";
  return exitCode === 0 ? "success" : "error";
}

function toolPair(
  idPrefix: string,
  createdAt: number,
  toolCallId: string,
  toolName: string,
  input: unknown,
  status: ToolCallStatus,
  modelText: string,
  presentation?: ToolResultPresentation,
): HistoryItem[] {
  const assistant: HistoryItem = {
    id: `${idPrefix}:call`,
    createdAt,
    message: { role: "assistant", content: [{ type: "tool_call", toolCallId, toolName, input }] },
  };
  const result: HistoryItem = {
    id: `${idPrefix}:result`,
    createdAt: createdAt + 1,
    message: {
      role: "tool",
      content: [{ type: "tool_result", toolCallId, toolName, text: modelText, status, ...(presentation ? { presentation } : {}) }],
    },
  };
  return [assistant, result];
}

function projectCommandExecution(
  turnId: string,
  item: CodexThreadReadItem,
  createdAt: number,
): HistoryItem[] {
  if (typeof item.command !== "string") return [projectFallback(turnId, item, createdAt)];
  const input = { command: item.command, ...(typeof item.cwd === "string" ? { cwd: item.cwd } : {}) };
  const status = statusFor(item.status);
  const modelText = typeof item.aggregatedOutput === "string" ? item.aggregatedOutput : "";
  return toolPair(`${turnId}:${item.id}`, createdAt, item.id, "Bash", input, status, modelText);
}

/**
 * One shadow-log row projects the same Bash tool_call/tool_result pair a
 * native commandExecution item would (cut §2(e)). The id is keyed on
 * `seqInTurn`, not `positionInTurn`: two commands can share one
 * `positionInTurn` (both anchored before the same native item), and
 * `seqInTurn` is unique within the turn by construction (codex-engine.ts).
 */
function projectShadowCommand(turnId: string, item: ShadowCommandItem, createdAt: number): HistoryItem[] {
  const input = { command: item.command, ...(item.cwd !== undefined ? { cwd: item.cwd } : {}) };
  const status = shadowStatusFor(item.exitCode);
  const modelText = item.outputHead ?? "";
  const idPrefix = `${turnId}:shadow:${item.seqInTurn}`;
  return toolPair(idPrefix, createdAt, idPrefix, "Bash", input, status, modelText);
}

/** Multi-file change: projects EVERY changed file as its own tool_call/tool_result pair (not just the first). */
function projectFileChange(turnId: string, item: CodexThreadReadItem, createdAt: number): HistoryItem[] {
  const changes = (item.changes ?? []).filter(
    (change): change is { path: string; diff?: string | null } => typeof change.path === "string",
  );
  if (changes.length === 0) return [projectFallback(turnId, item, createdAt)];
  const status = statusFor(item.status);
  const modelText = typeof item.aggregatedOutput === "string" ? item.aggregatedOutput : "";
  return changes.flatMap((change, index) => {
    const input = { file_path: change.path, ...(typeof change.diff === "string" ? { content: change.diff } : {}) };
    return toolPair(`${turnId}:${item.id}:${index}`, createdAt, `${item.id}:${index}`, "Write", input, status, modelText);
  });
}

/**
 * Codex persists each app-server dynamic tool call as ONE `dynamicToolCall`
 * thread item with its arguments and output. The v2 schema names the field
 * `id`, not `callId`, but the 0.160.0 native thread/read capture
 * `/private/tmp/anycode-226-native-read.json` proves it preserves the request
 * callId verbatim. That id is therefore the stable correlation id for both
 * halves of AnyCode's hydrated transcript pair.
 */
function projectDynamicToolCall(
  turnId: string,
  item: CodexThreadReadItem,
  createdAt: number,
  agentPresentations?: ReadonlyMap<string, ToolResultPresentation>,
): HistoryItem[] {
  // 4764 review F7: the anycode_browser_* tools ride the same dynamicToolCall
  // item type (dynamic-tool-bridge.ts). Project them like the agent tool, minus
  // the presentation machinery: canonical tool name straight from the item's
  // own `tool` string, args as-is, inputText joined, an image output as an
  // honest placeholder (the base64 never enters the transcript). Without this,
  // EVERY resumed Codex transcript degraded its browser calls to the
  // "[not represented]" stub — the live transcript showed a proper card.
  if (typeof item.tool === "string" && item.tool.startsWith("anycode_browser_")) {
    return projectBrowserDynamicToolCall(turnId, item, createdAt);
  }
  if (item.tool !== "anycode_agent") return [projectFallback(turnId, item, createdAt)];

  const inputRecord = record(item.arguments);
  const input = inputRecord === null || Array.isArray(item.arguments) ? { arguments: item.arguments } : inputRecord;
  const outputs = Array.isArray(item.contentItems) ? item.contentItems : [];
  const textParts = outputs.map((output) => {
    const value = record(output);
    if (value === null) return "[Codex dynamic tool returned an unreadable output item]";
    if (value.type === "inputText" && typeof value.text === "string") return value.text;
    if (value.type === "inputImage") return "[Codex dynamic tool returned an image output, omitted from text history]";
    if (value.type === "inputAudio") return "[Codex dynamic tool returned an audio output, omitted from text history]";
    const type = typeof value.type === "string" ? value.type : "unknown";
    return `[Codex dynamic tool output ${type} is not represented in AnyCode's transcript format]`;
  });
  let modelText = textParts.join("");
  const presentation = agentPresentations?.get(item.id);
  const subagentFinalStatus = presentation?.subagent?.final.status;
  let status: ToolCallStatus;
  if (item.status === "completed" && item.success === true) {
    status = "success";
  } else if (item.status === "inProgress") {
    // Core has no pending state in persisted history. Close the pair and say
    // plainly that this snapshot did not contain a final outcome.
    status = "cancelled";
    const detail = subagentFinalStatus === "completed"
      ? "AnyCode child metadata says completed, but its Codex dynamic tool call was still in progress when history was read; the final tool result is unknown."
      : "AnyCode agent call was still in progress when Codex history was read; its final outcome is unknown.";
    modelText = [modelText, detail].filter(Boolean).join("\n\n");
  } else {
    status = "error";
    if (item.status === "completed" && item.success !== false && subagentFinalStatus === undefined) {
      modelText = [modelText, "Codex did not retain whether this AnyCode agent call succeeded."].filter(Boolean).join("\n\n");
    } else if (item.status !== "failed" && item.status !== "completed") {
      modelText = [modelText, `Codex retained an unrecognized AnyCode agent status: ${String(item.status)}.`].filter(Boolean).join("\n\n");
    }
  }
  if (subagentFinalStatus !== undefined) {
    // A matching durable AnyCode card can refine failures into more specific
    // child outcomes such as requested Stop vs child error. Its `completed`
    // marker proves the child loop ended, not that Codex's dynamic tool call
    // succeeded; native success remains the only positive success evidence.
    if (subagentFinalStatus !== "completed") status = subagentFinalStatus;
  }
  if (modelText.length === 0 && status !== "success") modelText = "AnyCode agent call returned no retained text output.";

  return toolPair(`${turnId}:${item.id}`, createdAt, item.id, "Agent", input, status, modelText, presentation);
}

/**
 * 4764 review F7: the browser twin of the agent projection above. The wire
 * name IS the discriminator ("anycode_browser_click" etc. — the frozen §2.2
 * table in browser-bridge.ts), so the canonical transcript name is derived by
 * slicing the prefix; an unknown suffix would mean a drifted table, and the
 * pair still renders honestly under whatever name the item carried.
 */
function projectBrowserDynamicToolCall(turnId: string, item: CodexThreadReadItem, createdAt: number): HistoryItem[] {
  const wireName = item.tool as string;
  const canonical = `Browser${wireName.slice("anycode_browser_".length).replace(/(^|_)([a-z])/g, (_m, p1: string, p2: string) => (p1 === "_" ? p2.toUpperCase() : p2.toUpperCase()))}`;
  const input = record(item.arguments) ?? {};
  const outputs = Array.isArray(item.contentItems) ? item.contentItems : [];
  const text = outputs.map((output) => {
    const value = record(output);
    if (value === null) return "";
    if (value.type === "inputText" && typeof value.text === "string") return value.text;
    if (value.type === "inputImage") return "[image omitted]";
    return "";
  }).filter(Boolean).join("");
  const status: ToolCallStatus = item.status === "inProgress" ? "cancelled" : item.success === true ? "success" : "error";
  return toolPair(`${turnId}:${item.id}`, createdAt, item.id, canonical, input, status, text);
}

function textBlock(turnId: string, item: CodexThreadReadItem, createdAt: number, text: string): HistoryItem {
  const message: ChatMessage = { role: "assistant", content: [{ type: "text", text }] };
  return { id: `${turnId}:${item.id}`, createdAt, message };
}

/** `plan`: EXPERIMENTAL proposed-plan text (schema `PlanThreadItem.text`) — surfaced, not reduced to a bare type label. */
function projectPlan(turnId: string, item: CodexThreadReadItem, createdAt: number): HistoryItem {
  const text = typeof item.text === "string" && item.text.length > 0 ? item.text : "(empty plan)";
  return textBlock(turnId, item, createdAt, `[Codex plan]\n${text}`);
}

function projectFallback(turnId: string, item: CodexThreadReadItem, createdAt: number): HistoryItem {
  return textBlock(turnId, item, createdAt, `[Codex ${item.type} item — not represented in AnyCode's transcript format]`);
}

function projectItem(
  turnId: string,
  item: CodexThreadReadItem,
  createdAt: number,
  agentPresentations?: ReadonlyMap<string, ToolResultPresentation>,
): HistoryItem[] {
  switch (item.type) {
    case "userMessage": {
      const { text, images } = userMessageContent(item);
      return [
        {
          id: `${turnId}:${item.id}`,
          createdAt,
          message: { role: "user", content: text, ...(images.length > 0 ? { images } : {}) },
        },
      ];
    }
    case "agentMessage": {
      const text = typeof item.text === "string" ? item.text : "";
      return [
        {
          id: `${turnId}:${item.id}`,
          createdAt,
          message: { role: "assistant", content: [{ type: "text", text }] },
        },
      ];
    }
    case "commandExecution":
      return projectCommandExecution(turnId, item, createdAt);
    case "fileChange":
      return projectFileChange(turnId, item, createdAt);
    case "dynamicToolCall":
      return projectDynamicToolCall(turnId, item, createdAt, agentPresentations);
    case "plan":
      return [projectPlan(turnId, item, createdAt)];
    // Hidden on purpose: live Codex never shows reasoning (event-translator.ts
    // EXCLUDED_ITEM_TYPES), so a resumed transcript must not either.
    case "reasoning":
      return [];
    default:
      return [projectFallback(turnId, item, createdAt)];
  }
}

/** One projected `HistoryItem` tagged with whether it originated from a shadow (command-log) row rather than a native one — the cap (W8 MEDIUM-2) needs this to tell an honest "some command output was discarded" marker from the plain native-truncation one. */
interface TaggedItem {
  item: HistoryItem;
  shadow: boolean;
}

/**
 * Interleaves one turn's native items (already in their own relative
 * completion order — `thread/read` only ever appends) with its shadow
 * commands, each anchored to a native-side insertion point (`positionInTurn`,
 * module header). Sorts shadow rows by `(positionInTurn, seqInTurn)`, then for
 * every native index emits whichever not-yet-emitted shadow rows anchor at or
 * before it (`<=`) immediately before that native item; any shadow rows left
 * after the walk (anchored at or past `native.length`) are appended at the
 * end. Nothing is ever dropped.
 */
function mergeTurnItems(
  turnId: string,
  native: CodexThreadReadItem[],
  shadow: ShadowCommandItem[],
  cursorStart: number,
  agentPresentations?: ReadonlyMap<string, ToolResultPresentation>,
): { items: TaggedItem[]; nextCursor: number } {
  const nativeCommandIds = new Set(native.filter((item) => item.type === "commandExecution").map((item) => item.id));
  const sortedShadow = shadow.filter((row) => row.itemId === undefined || !nativeCommandIds.has(row.itemId))
    .sort((a, b) => a.positionInTurn - b.positionInTurn || a.seqInTurn - b.seqInTurn);
  const items: TaggedItem[] = [];
  let cursor = cursorStart;
  let shadowIndex = 0;
  let nativeVisibleCount = 0;

  const emit = (projected: HistoryItem[], shadowOrigin: boolean): void => {
    for (const item of projected) items.push({ item, shadow: shadowOrigin });
    cursor += projected.length;
  };

  for (let nativeIndex = 0; nativeIndex < native.length; nativeIndex += 1) {
    while (shadowIndex < sortedShadow.length && sortedShadow[shadowIndex]!.positionInTurn <= nativeVisibleCount) {
      emit(projectShadowCommand(turnId, sortedShadow[shadowIndex]!, cursor), true);
      shadowIndex += 1;
    }
    emit(projectItem(turnId, native[nativeIndex]!, cursor, agentPresentations), false);
    if (NATIVE_PERSISTED.has(native[nativeIndex]!.type)) nativeVisibleCount += 1;
  }
  for (; shadowIndex < sortedShadow.length; shadowIndex += 1) {
    emit(projectShadowCommand(turnId, sortedShadow[shadowIndex]!, cursor), true);
  }

  return { items, nextCursor: cursor };
}

/** When a cap cuts through a native tool pair, discard the remaining result half too. */
function startsWithToolResultWhoseCallWasDropped(items: TaggedItem[], start: number): boolean {
  const candidate = items[start]?.item.message;
  if (candidate?.role !== "tool") return false;
  return candidate.content.some((part) => {
    if (part.type !== "tool_result") return false;
    return items.slice(0, start).some(({ item }) => {
      const message = item.message;
      return message.role === "assistant" && message.content.some((candidatePart) =>
        candidatePart.type === "tool_call" && candidatePart.toolCallId === part.toolCallId);
    });
  });
}

/**
 * `thread/read` result + the host's own command shadow log -> capped
 * `HistoryItem[]` (cut §2(e)/§3.6). Deterministic given the same input — no
 * I/O, no clock reads (every `createdAt` is derived from the turn's own
 * `startedAt`).
 *
 * Capping (W8 MEDIUM-2 — pre-fix, an orphan tail (W7 HIGH-3) longer than
 * `maxItems` could evict every in-bounds item, native turns included: the old
 * cap concatenated the orphan tail AFTER the real turns and kept the LAST
 * `maxItems` of that single combined list, so a long-enough orphan tail
 * pushed the actual conversation entirely out of the window — the exact GUI
 * failure "after relaunch the whole conversation is gone, only old commands
 * remain"). The fix caps the two sources SEPARATELY and asymmetrically,
 * because they are not equally trustworthy: in-bounds items (native text +
 * shadow commands actually anchored inside a real turn) are never evicted in
 * favor of the orphan tail.
 *  1. `inBounds` = every item the turn walk above produced, in order. If it
 *     already fits `maxItems`, nothing is dropped from it and the leftover
 *     `maxItems - inBounds.length` becomes the orphan tail's budget. If it
 *     does not fit, only its LAST `maxItems` items are kept (oldest evicted
 *     first, same rule as before this fix) and the orphan budget is 0.
 *  2. `orphanRows` (ascending `(turnOrdinal, positionInTurn, seqInTurn)`,
 *     same ordering as before this fix) fills that budget from its OWN end
 *     (newest orphans first) — but only in WHOLE rows: each row is the
 *     `tool_call`/`tool_result` pair one shadow command projects to (always
 *     exactly 2 `HistoryItem`s), so `Math.floor(budget / 2)` whole rows fit;
 *     an odd leftover slot is left unused rather than splitting a pair (a
 *     lone `tool_result` with no matching `tool_call` would otherwise render
 *     as a broken transcript). A budget of 0 emits no orphan tail at all.
 * The leading truncation marker is chosen honestly: if EVERY dropped item
 * (from either source) was a native one, the existing
 * `TRUNCATION_MARKER_TEXT` stands (native thread retains full history — still
 * true). If at least one dropped item was shadow-sourced — an orphan row, or
 * a shadow command that was anchored inside an in-bounds turn but fell out of
 * the in-bounds cap — that claim is false, so the honest
 * `COMMAND_OUTPUT_TRUNCATED_MARKER_TEXT` is used instead. Exactly one leading
 * marker either way, never two (the separate `shadowMissing` marker below is
 * an orthogonal concern and can still stack on top).
 */
export function projectCodexHistory(
  thread: CodexThreadRead,
  shadow: ShadowCommandItem[],
  opts: ProjectCodexHistoryOptions,
): HistoryItem[] {
  const turns = thread.thread.turns ?? [];
  const shadowByTurn = new Map<number, ShadowCommandItem[]>();
  for (const row of shadow) {
    const list = shadowByTurn.get(row.turnOrdinal);
    if (list === undefined) shadowByTurn.set(row.turnOrdinal, [row]);
    else list.push(row);
  }

  const inBounds: TaggedItem[] = [];
  let cursor = 0;
  turns.forEach((turn, turnOrdinal) => {
    const turnStartedAtMs = typeof turn.startedAt === "number" ? turn.startedAt * 1000 : 0;
    const merged = mergeTurnItems(
      turn.id,
      turn.items ?? [],
      shadowByTurn.get(turnOrdinal) ?? [],
      turnStartedAtMs,
      opts.agentPresentations,
    );
    inBounds.push(...merged.items.map(tagged => opts.nativeTurnIds ? ({...tagged,item:{...tagged.item,turnId:turn.id}}) : tagged));
    cursor = merged.nextCursor;
    shadowByTurn.delete(turnOrdinal);
  });

  // Orphan shadow rows (W7 HIGH-3): any turnOrdinal `thread/read` returned no
  // turn for (a resume window narrower than the shadow log's own history, or
  // a future ordinal-numbering drift) — everything `shadowByTurn` still holds
  // once every real turn has been walked, since each matched ordinal was
  // deleted above. The module header's "Nothing is ever dropped" applies to
  // these exactly as to in-bounds rows: projected as a deterministic tail,
  // sorted by (turnOrdinal, positionInTurn, seqInTurn), each row keyed to a
  // synthetic turn id derived from its own ordinal — deterministic and unable
  // to collide with any real native turn id (those are opaque server ids,
  // never this literal shape) — with createdAt continuing the cursor left by
  // the last emitted item. Grouped per-ROW (not flattened) so the cap below
  // can never keep half of a `tool_call`/`tool_result` pair.
  const orphanRows: HistoryItem[][] = [...shadowByTurn.entries()]
    .flatMap(([turnOrdinal, rows]) => rows.map((row) => ({ turnOrdinal, row })))
    .sort(
      (a, b) =>
        a.turnOrdinal - b.turnOrdinal || a.row.positionInTurn - b.row.positionInTurn || a.row.seqInTurn - b.row.seqInTurn,
    )
    .map(({ turnOrdinal, row }) => {
      const projected = projectShadowCommand(`${thread.thread.id}:orphan-turn-${turnOrdinal}`, row, cursor);
      cursor += projected.length;
      return projected;
    });

  let kept = inBounds;
  let droppedInBoundsShadow = false;
  let orphanBudget = opts.maxItems - inBounds.length;
  if (orphanBudget < 0) {
    let dropCount = -orphanBudget;
    while (startsWithToolResultWhoseCallWasDropped(inBounds, dropCount)) dropCount += 1;
    droppedInBoundsShadow = inBounds.slice(0, dropCount).some((tagged) => tagged.shadow);
    kept = inBounds.slice(dropCount);
    orphanBudget = 0;
  }

  const orphanRowsFit = Math.floor(orphanBudget / 2);
  const keptOrphanRows = orphanRowsFit > 0 ? orphanRows.slice(orphanRows.length - orphanRowsFit) : [];
  const droppedOrphanRows = orphanRows.length - keptOrphanRows.length;

  const finalItems = [...kept.map((tagged) => tagged.item), ...keptOrphanRows.flat()];
  const anyDropped = kept.length < inBounds.length || droppedOrphanRows > 0;
  const anyShadowDropped = droppedInBoundsShadow || droppedOrphanRows > 0;

  const capped = !anyDropped && opts.truncated !== true
    ? finalItems
    : (() => {
        const marker: HistoryItem = {
          id: `${thread.thread.id}:truncation-marker`,
          createdAt: (finalItems[0]?.createdAt ?? 0) - 1,
          kind: "compact_summary",
          message: {
            role: "assistant",
            content: [{ type: "text", text: anyShadowDropped ? COMMAND_OUTPUT_TRUNCATED_MARKER_TEXT : TRUNCATION_MARKER_TEXT }],
          },
        };
        return [marker, ...finalItems];
      })();

  if (opts.shadowMissing !== true) return capped;
  const missingMarker: HistoryItem = {
    id: `${thread.thread.id}:shadow-missing-marker`,
    createdAt: (capped[0]?.createdAt ?? 0) - 1,
    kind: "compact_summary",
    message: { role: "assistant", content: [{ type: "text", text: SHADOW_MISSING_MARKER_TEXT }] },
  };
  return [missingMarker, ...capped];
}
