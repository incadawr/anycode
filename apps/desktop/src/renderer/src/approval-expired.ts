import type { WireExpiredApproval } from "../../shared/protocol.js";
import { summarizeInput } from "./components/ToolCallCard.js";
import type { PermissionUiRequest } from "./store.js";

const TARGET_MAX = 80;

/** What the model chose (a command, a path, a tool name) as one quiet line: no control, format (bidi, zero-width, tag) characters, and no backtick. */
function plain(text: string): string {
  return text.replace(/[\p{Cc}\p{Cf}\u2028\u2029`]/gu, " ").replace(/\s+/g, " ").trim();
}

/** The part of a call the user recognises it by. Codex's tools carry theirs under other names than the ones the card knows. */
function targetOf(toolName: string, input: unknown): string {
  const record = input !== null && typeof input === "object" ? (input as Record<string, unknown>) : {};
  if (toolName === "CodexExec" && typeof record.command === "string") return record.command;
  if (toolName === "CodexApplyPatch" && Array.isArray(record.paths)) return record.paths.filter((path) => typeof path === "string").join(", ");
  return summarizeInput(toolName, input);
}

/** "Write /path/to/file": the expired ask on one line, for the banner. Never sent to the agent: it is the model's own text. */
export function describeExpiredAsk(expired: Pick<WireExpiredApproval, "toolName" | "input">): string {
  const tool = plain(expired.toolName) || "tool";
  const target = plain(targetOf(expired.toolName, expired.input));
  // By characters, not UTF-16 units: a cut must not split an emoji.
  const characters = Array.from(target);
  const clipped = characters.length > TARGET_MAX ? `${characters.slice(0, TARGET_MAX - 1).join("")}…` : target;
  return clipped === "" ? tool : `${tool} ${clipped}`;
}

/** The expired ask as the permission window shows it: the same details, no countdown. */
export function expiredAskAsRequest(expired: WireExpiredApproval): PermissionUiRequest {
  return {
    requestId: expired.requestId,
    ...(expired.toolCallId !== undefined ? { toolCallId: expired.toolCallId } : {}),
    toolName: expired.toolName,
    input: expired.input,
    mode: expired.mode,
    metadata: expired.metadata,
    ...(expired.orchestrate !== undefined ? { orchestrate: expired.orchestrate } : {}),
    ...(expired.workspaceWriteInside !== undefined ? { workspaceWriteInside: expired.workspaceWriteInside } : {}),
  };
}

/** A tool name as a plain identifier. A hostile server can name its tool anything, and this goes to the agent as the user's words. */
function toolIdentifier(toolName: string): string {
  return toolName.replace(/[^A-Za-z0-9_.:-]/g, "").slice(0, 64) || "tool";
}

/**
 * The message that sends the agent back to the step that was denied. It names the tool and nothing the model wrote: the agent
 * has the denied call in front of it. `review`: the user has approved that exact call once. `ask`: nothing is approved; the
 * agent retries and the user is asked again, with whatever it asks for now. Neither says to run a call that already ran again.
 */
export function retryPromptText(mode: "review" | "ask", expired: Pick<WireExpiredApproval, "toolName">): string {
  const tool = `\`${toolIdentifier(expired.toolName)}\``;
  return mode === "review"
    ? `The approval request for your last denied ${tool} call expired before I answered. I have now approved that exact call once: make it again, unchanged, as your next action. If it already ran, do not run it again.`
    : `The approval request for your last denied ${tool} call expired before the user answered, so it was denied. Retry that step now; the user will be asked again. If it already ran, do not run it again.`;
}
