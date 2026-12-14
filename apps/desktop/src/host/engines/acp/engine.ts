import { randomUUID } from 'node:crypto';
import type { AgentEvent, HistoryItem, PermissionMode, ReasoningEffort } from '@anycode/core';
import type { SessionNotification } from '@agentclientprotocol/sdk';
import type { EngineCapabilities, RunTurnOptions, SessionEngine } from '../session-engine.js';
import { AcpEvents } from './events.js';
import { AcpTransport } from './transport.js';
import { requestAcpPermission } from './permissions.js';
import type { IpcPermissionBroker } from '../../permission-broker.js';
import { AcpHistory, AcpReplay, reconcileReplay } from './history.js';

export type AcpRecovery = { nativeId: string; history: readonly HistoryItem[]; complete: boolean };
export type AcpSave = (nativeId: string, history: readonly HistoryItem[], complete: boolean) => Promise<void>;

export const ACP_CAPABILITIES: EngineCapabilities = {
  supportsCorePermissions: false, supportsRewind: false, supportsWorkflow: false,
  supportsGitMutations: false, supportsContextUsage: false, supportsContextBreakdown: false,
  supportsInteractiveApprovals: false, costAccounting: false, supportsModelSelection: false,
  supportsReasoningEffort: false, supportsImages: false, supportsTasks: false,
  supportsFileSnapshots: false, supportsManualCompact: false,
};

/** One process per session; without a live approval bridge questions fail closed. */
export class AcpEngine implements SessionEngine {
  readonly id = 'acp' as const;
  readonly capabilities: EngineCapabilities;
  private transport!: AcpTransport;
  private sessionId = '';
  private active?: (update: SessionNotification) => void;
  private busy = false;
  private disposed = false;
  private turn = 0;
  private readonly planId = `acp-plan-${randomUUID()}`;
  private history = new AcpHistory();
  private save?: AcpSave;
  private writes: Promise<void> = Promise.resolve();
  private pendingSave?: { complete: boolean };
  private writing = false;
  private saveTimer?: ReturnType<typeof setTimeout>;
  private constructor(private readonly approvals?: { broker: IpcPermissionBroker; available: () => boolean }) { this.capabilities = { ...ACP_CAPABILITIES, supportsInteractiveApprovals: !!approvals }; }

  static async boot(executable: string, cwd: string, env: NodeJS.ProcessEnv, process?: (pid: number, exited: boolean) => void, approvals?: { broker: IpcPermissionBroker; available: () => boolean }, recovery?: AcpRecovery, save?: AcpSave): Promise<AcpEngine> {
    const engine = new AcpEngine(approvals);
    engine.save = save;
    const transport = engine.transport = new AcpTransport(executable, cwd, env, {
      update: async update => { engine.active?.(update); },
      process,
      permission: async request => {
        if (!engine.active || engine.disposed) return { outcome: { outcome: 'cancelled' } };
        if (approvals && approvals.available()) return requestAcpPermission(request, approvals.broker);
        const denied = request.options.filter(option => option.kind === 'reject_once');
        return denied.length === 1 ? { outcome: { outcome: 'selected', optionId: denied[0]!.optionId } } : { outcome: { outcome: 'cancelled' } };
      },
    });
    try {
      const initialized = await transport.initialize();
      if (recovery) {
        engine.sessionId = recovery.nativeId;
        engine.history = new AcpHistory(recovery.history);
        if (initialized.agentCapabilities?.loadSession) {
          const replay = new AcpReplay();
          let replayFailed = false;
          engine.active = update => { try { replay.update(update); } catch { replayFailed = true; } };
          try { await transport.loadSession(cwd, recovery.nativeId); } finally { engine.active = undefined; }
          if (replayFailed) throw new Error('Unsupported ACP replay');
          const items = reconcileReplay(recovery.history, replay.finish());
          if (!items) throw new Error('ACP replay incomplete');
          await save?.(recovery.nativeId, items, true);
          engine.history = new AcpHistory(items);
        } else if (initialized.agentCapabilities?.sessionCapabilities?.resume && recovery.complete) {
          await transport.resumeSession(cwd, recovery.nativeId);
        } else throw new Error('ACP recovery unavailable');
      } else {
        engine.sessionId = (await transport.newSession(cwd)).sessionId;
      }
      return engine;
    } catch (error) {
      await transport.close().catch(() => {});
      const e = error as { code?: unknown; message?: unknown };
      if (e?.code === -32000 && typeof e.message === 'string' && /^Authentication required(?:$|:)/.test(e.message)) throw new Error('OpenCode authentication required. Run opencode acp --login and retry.');
      if (error instanceof Error && error.message === 'Unsupported ACP protocol version') throw new Error('OpenCode uses an incompatible ACP protocol version.');
      throw new Error('OpenCode could not start an ACP session. Check the CLI and retry.');
    }
  }
  mode(): PermissionMode { return 'build'; }
  reasoningEffort(): ReasoningEffort | undefined { return undefined; }
  setReasoningEffort(): void {}
  historyItems(): readonly HistoryItem[] { return this.history.snapshot(); }
  nativeSessionId(): string { return this.sessionId; }

  private queueSave(complete: boolean): void {
    if (!this.save) return;
    this.pendingSave = { complete };
    if (this.writing) return;
    this.writing = true;
    this.writes = this.writes.then(async () => {
      try {
        while (this.pendingSave) {
          const next = this.pendingSave;
          this.pendingSave = undefined;
          await this.save!(this.sessionId, this.history.snapshot(), next.complete);
        }
      } finally { this.writing = false; }
    });
    // The rejection is observed by the next awaited flush, not by the event callback.
    void this.writes.catch(() => {});
  }

  private scheduleSave(): void {
    if (!this.save || this.saveTimer) return;
    this.saveTimer = setTimeout(() => { this.saveTimer = undefined; this.queueSave(false); }, 1000);
    this.saveTimer.unref();
  }

  private cancelScheduledSave(): boolean {
    if (!this.saveTimer) return false;
    clearTimeout(this.saveTimer);
    this.saveTimer = undefined;
    return true;
  }

  async *runTurn(input: string, options: RunTurnOptions): AsyncIterable<AgentEvent> {
    const turn = ++this.turn;
    if (this.busy || this.disposed || options.signal.aborted) {
      options.onInputNotSent?.();
      yield { type: 'turn_start', turn };
      if (!options.signal.aborted) yield { type: 'error', error: new Error('ACP is unavailable'), safe: { code: 'acp_unavailable', message: 'OpenCode is unavailable. Start a new session.' } };
      yield { type: 'turn_end', turn, finishReason: options.signal.aborted ? 'other' : 'error' };
      yield { type: 'loop_end', reason: options.signal.aborted ? 'cancelled' : 'error', turns: turn };
      return;
    }
    this.busy = true;
    try {
      this.queueSave(false);
      await this.writes;
    } catch {
      this.busy = false;
      this.disposed = true;
      void this.transport.close().catch(() => {});
      options.onInputNotSent?.();
      yield { type: 'turn_start', turn };
      yield { type: 'error', error: new Error('ACP history unavailable'), safe: { code: 'acp_history_failed', message: 'OpenCode history could not be saved. Start a new session.' } };
      yield { type: 'turn_end', turn, finishReason: 'error' };
      yield { type: 'loop_end', reason: 'error', turns: turn };
      return;
    }
    const projection = new AcpEvents(turn, this.planId);
    const queue: AgentEvent[] = [{ type: 'turn_start', turn }];
    let wake: (() => void) | undefined;
    let done = false;
    const enqueue = (events: AgentEvent[]) => { queue.push(...events); wake?.(); wake = undefined; };
    let interrupted = false;
    const interruptedText = new Set<string>();
    let accepted = false;
    this.active = update => { if (!interrupted) enqueue(projection.update(update)); };
    let abortDeadline: ReturnType<typeof setTimeout> | undefined;
    const abort = () => {
      if (done || interrupted) return;
      interrupted = true;
      this.active = undefined;
      this.approvals?.broker.denyAll('turn cancelled', 'turn_cancelled');
      void this.transport.cancel(this.sessionId).catch(() => {});
      const closing = projection.interrupt();
      for (const event of closing) if ((event.type === 'text_end' || event.type === 'reasoning_end')) interruptedText.add(event.id);
      enqueue(closing);
      abortDeadline = setTimeout(() => {
        if (done) return;
        enqueue(projection.finish('cancelled'));
        done = true;
        // Without a terminal response late updates cannot be assigned safely.
        void this.dispose('session-close');
        wake?.(); wake = undefined;
      }, 3000);
    };
    options.signal.addEventListener('abort', abort, { once: true });
    if (options.signal.aborted) {
      interrupted = true;
      options.onInputNotSent?.();
      enqueue(projection.finish('cancelled'));
      done = true;
    }
    if (!interrupted) {
      try {
        const result = this.transport.prompt(this.sessionId, input, () => {
          this.history.user(input, options.turnId);
          this.history.endUser();
          this.queueSave(false);
          options.onInputDispatched?.();
        });
        void result.then(response => {
          if (done) return;
          try {
            options.onInputAccepted?.();
            accepted = true;
            enqueue(projection.finish(response.stopReason));
          } catch {
            enqueue([{ type: 'error', error: new Error('ACP delivery tracking failed'), safe: { code: 'acp_tracking_failed', message: 'OpenCode completed the input, but its delivery could not be recorded.' } }, ...projection.finish('error')]);
          }
          done = true; wake?.(); wake = undefined;
        }, () => {
          if (done) return;
          this.disposed = true;
          this.active = undefined;
          this.approvals?.broker.denyAll('connection lost', 'disconnect');
          enqueue([{ type: 'error', error: new Error('ACP connection lost'), safe: { code: 'acp_connection_lost', message: 'OpenCode disconnected. Delivery of the input is unknown; it will not be sent again.' } }, ...projection.finish('error')]);
          done = true; wake?.(); wake = undefined;
        });
      } catch {
        options.onInputNotSent?.();
        enqueue([{ type: 'error', error: new Error('ACP input not sent'), safe: { code: 'acp_not_sent', message: 'OpenCode could not accept the input.' } }, ...projection.finish('error')]);
        done = true;
      }
    }
    try {
      let terminal: Extract<AgentEvent, { type: 'turn_end' }> | undefined;
      while (queue.length || !done) {
        if (queue.length) {
          const event = queue.shift()!;
          if ((event.type === 'text_end' || event.type === 'reasoning_end') && interruptedText.has(event.id)) this.history.interruptText(event.id);
          this.history.event(event, options.turnId);
          if (event.type === 'text_delta' || event.type === 'reasoning_delta' || event.type === 'tool_call' || event.type === 'acp_tool_update' || event.type === 'tool_result') this.scheduleSave();
          if (event.type === 'turn_end') { terminal = event; continue; }
          if (event.type === 'loop_end') {
            this.cancelScheduledSave();
            this.queueSave(accepted && !interrupted);
            try { await this.writes; }
            catch {
              this.disposed = true;
              void this.transport.close().catch(() => {});
              yield { type: 'error', error: new Error('ACP history unavailable'), safe: { code: 'acp_history_failed', message: 'OpenCode completed the input, but its history could not be saved. Start a new session; do not resend automatically.' } };
              yield { type: 'turn_end', turn, finishReason: 'error' };
              yield { type: 'loop_end', reason: 'error', turns: turn };
              return;
            }
            if (terminal) yield terminal;
          }
          yield event;
        }
        else await new Promise<void>(resolve => { wake = resolve; });
      }
    } finally {
      if (this.cancelScheduledSave()) this.queueSave(false);
      if (abortDeadline) clearTimeout(abortDeadline);
      options.signal.removeEventListener('abort', abort);
      this.active = undefined;
      this.busy = false;
    }
  }
  dispose(_reason: 'session-close' | 'host-shutdown'): Promise<void> {
    this.disposed = true;
    this.active = undefined;
    this.approvals?.broker.denyAll('session closed', 'shutdown');
    if (this.cancelScheduledSave()) this.queueSave(false);
    const stopped = this.transport.close();
    return stopped.then(() => this.writes);
  }
}
