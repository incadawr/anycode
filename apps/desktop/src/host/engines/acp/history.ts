import { randomUUID } from 'node:crypto';
import type { AgentEvent, HistoryItem, PersistencePort } from '@anycode/core';
import type { SessionNotification } from '@agentclientprotocol/sdk';
import { AcpEvents } from './events.js';

// Persisted in the existing HistoryItem JSON envelope; only ACP uses this flag.
type AcpItem = HistoryItem & { acpInterruptedText?: true };

/** The native id is opaque; the envelope binds it to the static ACP profile. */
export function encodeAcpReference(nativeId: string, complete = false): string {
  if (!nativeId || nativeId.length > 4096) throw new Error('Invalid ACP native session identity');
  return JSON.stringify({ v: 1, profile: 'opencode', nativeId, complete });
}
export function decodeAcpReference(value: string | undefined): { nativeId: string; complete: boolean } | undefined {
  if (!value) return undefined;
  try {
    const parsed: unknown = JSON.parse(value);
    if (typeof parsed !== 'object' || parsed === null) return undefined;
    const ref = parsed as Record<string, unknown>;
    return ref.v === 1 && ref.profile === 'opencode' && typeof ref.nativeId === 'string' && ref.nativeId.length > 0 && ref.nativeId.length <= 4096 && typeof ref.complete === 'boolean' ? { nativeId: ref.nativeId, complete: ref.complete } : undefined;
  } catch { return undefined; }
}

/** Existing SQLite session metadata and transactional history replacement. */
export class AcpSessionStore {
  constructor(private readonly db: Pick<PersistencePort, 'getRootSession' | 'createSession' | 'loadHistory' | 'replaceHistory' | 'touchSession'>, private readonly sessionId: string, private readonly cwd: string) {}
  async load() {
    const meta = await this.db.getRootSession(this.sessionId);
    if (!meta || meta.engineId !== 'acp' || meta.workspace !== this.cwd) throw new Error('ACP session identity mismatch');
    return { meta, history: await this.db.loadHistory(this.sessionId), reference: decodeAcpReference(meta.externalSessionRef) };
  }
  async create(nativeId: string): Promise<void> {
    await this.db.createSession({ id: this.sessionId, workspace: this.cwd, model: 'OpenCode', mode: 'build', engineId: 'acp', externalSessionRef: encodeAcpReference(nativeId, true) });
  }
  async save(nativeId: string, items: readonly HistoryItem[], complete: boolean): Promise<void> {
    await this.db.touchSession(this.sessionId, { externalSessionRef: encodeAcpReference(nativeId, false) });
    await this.db.replaceHistory(this.sessionId, items);
    if (complete) await this.db.touchSession(this.sessionId, { externalSessionRef: encodeAcpReference(nativeId, true) });
  }
}

/** Mutable, host-owned projection; snapshots are detached before asynchronous writes. */
export class AcpHistory {
  private items: HistoryItem[];
  private readonly blocks = new Map<string, HistoryItem>();
  private readonly tools = new Map<string, HistoryItem>();
  private lastUser?: HistoryItem;
  constructor(initial: readonly HistoryItem[] = []) { this.items = structuredClone([...initial]); }
  snapshot(): HistoryItem[] { return structuredClone(this.items); }
  private add(message: HistoryItem['message'], turnId?: string): HistoryItem {
    const item: HistoryItem = { id: randomUUID(), createdAt: Date.now(), message, ...(turnId ? { turnId } : {}) };
    this.items.push(item); return item;
  }
  user(text: string, turnId?: string, append = false): void {
    if (append && this.lastUser?.message.role === 'user') this.lastUser.message.content += text;
    else this.lastUser = this.add({ role: 'user', content: text }, turnId);
  }
  endUser(): void { this.lastUser = undefined; }
  interruptText(id: string): void {
    const item = this.blocks.get(id) as AcpItem | undefined;
    if (item?.message.role === 'assistant' && (item.message.content[0]?.type === 'text' || item.message.content[0]?.type === 'reasoning')) item.acpInterruptedText = true;
  }
  event(event: AgentEvent, turnId?: string): void {
    switch (event.type) {
      case 'text_start': case 'reasoning_start': {
        const part = event.type === 'text_start' ? { type: 'text' as const, text: '' } : { type: 'reasoning' as const, text: '' };
        this.blocks.set(event.id, this.add({ role: 'assistant', content: [part] }, turnId)); break;
      }
      case 'text_delta': case 'reasoning_delta': {
        const item = this.blocks.get(event.id);
        if (item?.message.role === 'assistant') {
          const part = item.message.content[0];
          if (part && (part.type === 'text' || part.type === 'reasoning')) part.text += event.text;
        }
        break;
      }
      case 'text_end': case 'reasoning_end': this.blocks.delete(event.id); break;
      case 'tool_call': {
        const call = event.toolCall;
        this.tools.set(call.id, this.add({ role: 'assistant', content: [{ type: 'tool_call', toolCallId: call.id, toolName: call.name, input: structuredClone(call.input) }] }, turnId)); break;
      }
      case 'acp_tool_update': {
        const item = this.tools.get(event.toolCallId);
        if (item?.message.role === 'assistant') {
          const part = item.message.content[0];
          if (part?.type === 'tool_call') part.input = structuredClone(event.input);
        }
        break;
      }
      case 'tool_result': {
        const outcome = event.outcome;
        this.add({ role: 'tool', content: [{ type: 'tool_result', toolCallId: outcome.toolCallId, toolName: outcome.toolName, text: outcome.modelText, status: outcome.status }] }, turnId);
        break;
      }
    }
  }
}

/** Collect replay separately and publish only after the load response succeeds. */
export class AcpReplay {
  private readonly history = new AcpHistory();
  private projection = new AcpEvents(1, 'acp-replay-plan');
  private userOpen = false;
  private nextTurn = 1;
  update(notification: SessionNotification): void {
    const update = notification.update;
    if (update.sessionUpdate === 'user_message_chunk') {
      if (update.content.type !== 'text') throw new Error('Unsupported ACP replay content');
      if (!this.userOpen) {
        for (const event of this.projection.interrupt()) this.history.event(event);
        this.projection = new AcpEvents(++this.nextTurn, 'acp-replay-plan');
      }
      this.history.user(update.content.text, undefined, this.userOpen);
      this.userOpen = true;
      return;
    }
    this.userOpen = false;
    this.history.endUser();
    for (const event of this.projection.update(notification)) this.history.event(event);
  }
  finish(): HistoryItem[] {
    for (const event of this.projection.interrupt()) this.history.event(event);
    return this.history.snapshot();
  }
}

/** Do not replace a known local transcript with an incomplete replay. */
export function reconcileReplay(local: readonly HistoryItem[], replay: readonly HistoryItem[]): HistoryItem[] | undefined {
  // Keep the host's cancellation: OpenCode may replay a cancelled call as failed
  // with additional content, including when a provider reuses a tool id.
  // Match by occurrence and all original call fields, never by id alone.
  const cancelled = new Set<number>();
  for (let i = 0; i < local.length; i++) {
    const msg = local[i]!.message;
    if (msg.role !== 'tool' || msg.content.length !== 1 || msg.content[0]?.status !== 'cancelled') continue;
    for (let j = i - 1; j >= 0; j--) {
      const previous = local[j]!.message;
      if (previous.role === 'user') break;
      if (previous.role === 'assistant' && previous.content.length === 1 && previous.content[0]?.type === 'tool_call' && previous.content[0].toolCallId === msg.content[0].toolCallId) {
        cancelled.add(j); cancelled.add(i); break;
      }
    }
  }
  const projection = (items: readonly HistoryItem[]) => items.flatMap(item => {
    if (item.message.role === 'user') return item.message.content ? [`user:${item.message.content}`] : [];
    if (item.message.role === 'assistant') return item.message.content.flatMap(part => {
      if (part.type === 'text' || part.type === 'reasoning') return part.text ? [`${part.type}:${part.text}`] : [];
      return [`call:${part.toolCallId}:${JSON.stringify(part.input)}`];
    });
    return item.message.content.map(part => `result:${part.toolCallId}:${part.status}:${part.text}`);
  });
  // Cancellation exceptions apply only to single-part records, so every
  // other record remains subject to the original strict ordered check.
  const result = structuredClone([...replay]);
  let pos = 0;
  for (let i = 0; i < local.length; i++) {
    const expectedItem = local[i]!;
    const expectedProjection = projection([expectedItem]);
    if (expectedProjection.length === 0) continue;
    let found = false;
    while (pos < replay.length) {
      const actualItem = replay[pos]!;
      const actualProjection = projection([actualItem]);
      let matches = JSON.stringify(expectedProjection) === JSON.stringify(actualProjection);
      const interrupted = (expectedItem as AcpItem).acpInterruptedText === true;
      if (!matches && interrupted && expectedItem.message.role === 'assistant' && actualItem.message.role === 'assistant' && expectedItem.message.content.length === 1 && actualItem.message.content.length === 1) {
        const x = expectedItem.message.content[0], y = actualItem.message.content[0];
        if ((x?.type === 'text' || x?.type === 'reasoning') && y?.type === x.type) {
          if (!y.text.startsWith(x.text)) return undefined;
          matches = true;
        }
      }
      if (!matches && cancelled.has(i)) {
        const a = expectedItem.message, b = actualItem.message;
        if (a.role === 'assistant' && b.role === 'assistant' && a.content.length === 1 && b.content.length === 1) {
          const x = a.content[0], y = b.content[0];
          if (x?.type === 'tool_call' && y?.type === 'tool_call' && x.toolCallId === y.toolCallId && x.toolName === y.toolName && typeof x.input === 'object' && x.input !== null && typeof y.input === 'object' && y.input !== null) {
            matches = Object.entries(x.input).every(([key, value]) => JSON.stringify((y.input as Record<string, unknown>)[key]) === JSON.stringify(value));
          }
        } else if (a.role === 'tool' && b.role === 'tool' && a.content.length === 1 && b.content.length === 1) {
          const x = a.content[0], y = b.content[0];
          matches = !!x && !!y && x.toolCallId === y.toolCallId && x.toolName === y.toolName && x.status === 'cancelled' && (y.status === 'cancelled' || y.status === 'error');
        }
      }
      if (matches) {
        result[pos] = { ...structuredClone(expectedItem), message: cancelled.has(i) ? structuredClone(expectedItem.message) : result[pos]!.message };
        if (interrupted) (result[pos] as AcpItem).acpInterruptedText = true;
        pos++; found = true; break;
      }
      // An interrupted block must match the next nonempty replay record, not
      // a later block or a different role in the same turn.
      if (interrupted && actualProjection.length) return undefined;
      if (actualItem.message.role === 'user') return undefined;
      pos++;
    }
    if (!found) return undefined;
  }
  return local.length === 0 || replay.length > 0 ? result : undefined;
}

export function replayCoversLocal(local: readonly HistoryItem[], replay: readonly HistoryItem[]): boolean {
  return reconcileReplay(local, replay) !== undefined;
}
