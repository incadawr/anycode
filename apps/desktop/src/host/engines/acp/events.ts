import type { AgentEvent, FinishReason, LoopEndReason } from '@anycode/core';
import type { SessionNotification } from '@agentclientprotocol/sdk';

const limit = (value: unknown, n = 8192): string => typeof value === 'string' ? value.slice(0, n) : '';
type Tool = { input: Record<string, unknown>; proposed: boolean; started: boolean; ended: boolean };

/** A turn-local projection; it never runs the agent's tools. */
export class AcpEvents {
  private block?: { kind: 'text' | 'reasoning'; key: string; id: string };
  private sequence = 0;
  private readonly tools = new Map<string, Tool>();
  private finished = false;
  constructor(private readonly turn: number, private readonly planId: string) {}

  private closeBlock(out: AgentEvent[]) {
    if (!this.block) return;
    out.push(this.block.kind === 'text' ? { type: 'text_end', id: this.block.id } : { type: 'reasoning_end', id: this.block.id });
    this.block = undefined;
  }

  update(notification: SessionNotification): AgentEvent[] {
    if (this.finished) return [];
    const u = notification.update;
    const out: AgentEvent[] = [];
    if (u.sessionUpdate === 'agent_message_chunk' || u.sessionUpdate === 'agent_thought_chunk') {
      if (u.content.type !== 'text') return out;
      const kind = u.sessionUpdate === 'agent_message_chunk' ? 'text' : 'reasoning';
      const meta = u._meta as Record<string, unknown> | null | undefined;
      const key = limit(meta?.messageId, 256) || kind;
      if (!this.block || this.block.kind !== kind || this.block.key !== key) {
        this.closeBlock(out);
        const id = `acp-${this.turn}-${++this.sequence}`;
        this.block = { kind, key, id };
        out.push(kind === 'text' ? { type: 'text_start', id } : { type: 'reasoning_start', id });
      }
      const id = this.block.id;
      out.push(kind === 'text' ? { type: 'text_delta', id, text: u.content.text } : { type: 'reasoning_delta', id, text: u.content.text });
      return out;
    }
    if (u.sessionUpdate === 'tool_call' || u.sessionUpdate === 'tool_call_update') {
      this.closeBlock(out);
      const id = limit(u.toolCallId, 512);
      if (!id) return out;
      let tool = this.tools.get(id);
      if (tool?.ended) return out;
      if (!tool) { tool = { input: {}, proposed: false, started: false, ended: false }; this.tools.set(id, tool); }
      if (typeof u.title === 'string') tool.input.title = limit(u.title, 512);
      if (typeof u.kind === 'string') tool.input.kind = limit(u.kind, 128);
      if (Array.isArray(u.locations)) tool.input.paths = u.locations.slice(0, 40).map(x => limit(x.path, 1024));
      if (Array.isArray(u.content)) tool.input.content = u.content.slice(0, 20).map(c => {
        if (c.type === 'diff') return { type: 'diff', path: limit(c.path, 1024), oldText: limit(c.oldText), newText: limit(c.newText) };
        if (c.type === 'content' && c.content.type === 'text') return { type: 'text', text: limit(c.content.text) };
        return { type: c.type };
      });
      if (!tool.proposed) {
        tool.proposed = true;
        out.push({ type: 'tool_call', toolCall: { id, name: 'ACP', input: { ...tool.input } } });
      } else out.push({ type: 'acp_tool_update', toolCallId: id, input: { ...tool.input } });
      if (!tool.started && (u.status === 'in_progress' || u.status === 'completed' || u.status === 'failed')) {
        tool.started = true;
        out.push({ type: 'tool_execution_start', toolCallId: id, toolName: 'ACP', input: { ...tool.input } });
      }
      if (u.status === 'completed' || u.status === 'failed') {
        tool.ended = true;
        const text = JSON.stringify(tool.input.content ?? []).slice(0, 16384);
        const ok = u.status === 'completed';
        out.push({ type: 'tool_result', outcome: { toolCallId: id, toolName: 'ACP', status: ok ? 'success' : 'error', modelText: text, durationMs: 0, result: ok ? { ok: true, output: text } : { ok: false, error: text || 'Tool failed' } } });
      }
      return out;
    }
    if (u.sessionUpdate === 'plan') {
      this.closeBlock(out);
      out.push({ type: 'plan_update', planId: this.planId, entries: u.entries.slice(0, 200).map(e => ({ content: limit(e.content, 2048), status: e.status, priority: e.priority })) });
    }
    return out;
  }

  finish(reason: 'end_turn' | 'max_tokens' | 'max_turn_requests' | 'refusal' | 'cancelled' | 'error'): AgentEvent[] {
    if (this.finished) return [];
    this.finished = true;
    const out = this.interrupt();
    const finishReason: FinishReason = reason === 'end_turn' ? 'stop' : reason === 'max_tokens' ? 'length' : reason === 'refusal' ? 'content_filter' : reason === 'error' ? 'error' : 'other';
    const loopReason: LoopEndReason = reason === 'cancelled' ? 'cancelled' : reason === 'error' ? 'error' : reason === 'max_turn_requests' ? 'max_turns' : 'completed';
    if (reason === 'refusal') out.push({ type: 'engine_notice', level: 'warning', message: 'OpenCode refused this request.' });
    out.push({ type: 'turn_end', turn: this.turn, finishReason }, { type: 'loop_end', reason: loopReason, turns: this.turn });
    return out;
  }

  interrupt(): AgentEvent[] {
    const out: AgentEvent[] = [];
    this.closeBlock(out);
    for (const [id, tool] of this.tools) if (!tool.ended) {
      out.push({ type: 'tool_result', outcome: { toolCallId: id, toolName: 'ACP', status: 'cancelled', modelText: 'Tool did not complete', durationMs: 0, result: { ok: false, error: 'Tool did not complete', errorKind: 'cancelled' } } });
      tool.ended = true;
    }
    return out;
  }
}
