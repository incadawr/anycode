import { describe, expect, it } from 'vitest';
import type { TelemetryPort, TelemetryRecord } from '@anycode/core';
import { startAcpTelemetry } from './telemetry.js';

describe('ACP telemetry', () => {
  it('records engine and profile without text, tool arguments, output or invented usage', () => {
    const records: TelemetryRecord[] = [];
    const port = { record: (record: TelemetryRecord) => { records.push(record); } } as unknown as TelemetryPort;
    const tap = startAcpTelemetry(port, 'local');
    tap({ type: 'text_delta', id: 'x', text: 'private-marker' });
    tap({ type: 'tool_call', toolCall: { id: 't', name: 'ACP', input: { content: 'private-marker' } } });
    tap({ type: 'tool_result', outcome: { toolCallId: 't', toolName: 'ACP', status: 'success', modelText: 'private-marker', durationMs: 0, result: { ok: true, output: 'private-marker' } } });
    tap({ type: 'loop_end', reason: 'completed', turns: 1 });
    expect(records[0]).toMatchObject({ t: 'session_start', engine: 'acp', acpProfileId: 'opencode' });
    expect(records.some(record => record.t === 'usage')).toBe(false);
    expect(JSON.stringify(records)).not.toContain('private-marker');
  });
});
