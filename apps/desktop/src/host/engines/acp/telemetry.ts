import { buildEngineTelemetryTap, type TelemetryPort } from '@anycode/core';

/** Only protocol-independent counters cross the telemetry boundary. */
export function startAcpTelemetry(port: TelemetryPort, session: string) {
  port.record({ v: 1, ts: Date.now(), session, t: 'session_start', model: 'OpenCode', provider: 'acp', engine: 'acp', acpProfileId: 'opencode' });
  return buildEngineTelemetryTap(port, session);
}
