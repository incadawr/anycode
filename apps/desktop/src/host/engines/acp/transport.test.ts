import { describe, expect, it, vi } from 'vitest';
import { fileURLToPath } from 'node:url';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AcpTransport } from './transport.js';
import type { RequestPermissionResponse, SessionNotification } from '@agentclientprotocol/sdk';

const executable = fileURLToPath(new URL('./fixtures/agent.mjs', import.meta.url));
const cwd = process.cwd();
function setup(mode = '', outcome: RequestPermissionResponse = {outcome:{outcome:'cancelled'}}) {
  const updates: SessionNotification[] = [];
  const transport = new AcpTransport(executable, cwd, {PATH:process.env.PATH, ACP_FIXTURE_MODE: mode}, {
    update: async u => { updates.push(u); },
    permission: async request => {
      expect(request.sessionId).toBe('session');
      expect(request.options.map((o: {optionId: string}) => o.optionId)).toEqual(['original-allow', 'original-deny']);
      return outcome;
    },
  }, 300);
  return {transport, updates};
}
describe('ACP transport', () => {
  it.skipIf(process.platform === 'win32')('terminates descendants even if the leader exits first', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'acp-tree-')); const path = join(dir, 'pid');
    const transport = new AcpTransport(executable, cwd, {PATH:process.env.PATH, ACP_FIXTURE_MODE:'tree', ACP_PID_FILE:path}, { update: async () => {}, permission: async () => ({outcome:{outcome:'cancelled'}}) }, 1000);
    let pid = 0;
    try {
      await transport.initialize(); await transport.newSession(cwd); pid = Number(readFileSync(path, 'utf8'));
      await transport.close();
      await vi.waitFor(() => { let alive = true; try { process.kill(pid, 0); } catch { alive = false; } expect(alive).toBe(false); }, {timeout: 2000});
    } finally { if (pid) { try { process.kill(pid, 'SIGKILL'); } catch { /* exited */ } } await transport.close(); rmSync(dir, {recursive:true, force:true}); }
  });
  it.each([
    [{outcome:{outcome:'selected',optionId:'original-allow'}}, 'end_turn'],
    [{outcome:{outcome:'selected',optionId:'original-deny'}}, 'refusal'],
    [{outcome:{outcome:'cancelled'}}, 'end_turn'],
  ] as const)('handles interleaved updates and permission %j', async (outcome, reason) => {
    const {transport, updates} = setup('', outcome);
    try {
      await transport.initialize();
      expect((await transport.newSession(cwd)).sessionId).toBe('session');
      expect((await transport.prompt('session', 'hello')).stopReason).toBe(reason);
      expect(updates).toHaveLength(2);
      await transport.loadSession(cwd, 'session');
      expect(updates).toHaveLength(3);
    } finally { await transport.close(); }
  });
  it('cancels a pending question and ignores a late allow', async () => {
    let answer!: (value: RequestPermissionResponse) => void;
    let asked!: () => void;
    const question = new Promise<void>(resolve => { asked = resolve; });
    const transport = new AcpTransport(executable, cwd, {PATH:process.env.PATH}, {
      update: async () => {},
      permission: async () => { asked(); return new Promise(resolve => { answer = resolve; }); },
    }, 1000);
    try {
      await transport.initialize(); await transport.newSession(cwd);
      const prompt = transport.prompt('session', 'cancel');
      await question; await transport.cancel('session');
      expect((await prompt).stopReason).toBe('cancelled');
      answer({outcome:{outcome:'selected',optionId:'original-allow'}});
    } finally { await transport.close(); }
  });
  it('does not apply the handshake deadline to a pending prompt or permission', async () => {
    let answer!: (value: RequestPermissionResponse) => void;
    let asked!: () => void;
    const question = new Promise<void>(resolve => { asked = resolve; });
    const transport = new AcpTransport(executable, cwd, {PATH:process.env.PATH}, {
      update: async () => {},
      permission: async () => { asked(); return new Promise(resolve => { answer = resolve; }); },
    }, 300);
    try {
      await transport.initialize(); await transport.newSession(cwd);
      const prompt = transport.prompt('session', 'slow');
      await question;
      await new Promise(resolve => setTimeout(resolve, 450));
      answer({outcome:{outcome:'selected',optionId:'original-allow'}});
      expect((await prompt).stopReason).toBe('end_turn');
    } finally { await transport.close(); }
  });
  it('does not log malformed agent output', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    const {transport} = setup('malformed');
    try {
      await transport.initialize(); await transport.newSession(cwd);
      await transport.prompt('session', 'hello');
      expect(log).toHaveBeenCalled();
      expect(JSON.stringify(log.mock.calls)).not.toContain('private-marker-not-json');
    } finally { await transport.close(); log.mockRestore(); }
  });
  it.each(['stdout-eof', 'stdin-closed'])('fails without a prompt timeout on %s', async mode => {
    const {transport} = setup(mode);
    try {
      await transport.initialize(); await transport.newSession(cwd);
      await new Promise(resolve => setTimeout(resolve, 50));
      await expect(Promise.race([transport.prompt('session', 'hello'), new Promise((_, reject) => setTimeout(() => reject(new Error('test deadline')), 2000))])).rejects.not.toThrow('test deadline');
    } finally { await transport.close(); }
  });
  it('rejects a selected option not offered by the agent', async () => {
    const {transport} = setup('', {outcome:{outcome:'selected',optionId:'invented'}});
    try {
      await transport.initialize(); await transport.newSession(cwd);
      expect((await transport.prompt('session','invalid')).stopReason).toBe('end_turn');
    } finally { await transport.close(); }
  });
  it('refuses load when the capability was not advertised', async () => {
    const {transport} = setup('no-load');
    try { await transport.initialize(); expect(() => transport.loadSession(cwd, 'session')).toThrow('not supported'); }
    finally { await transport.close(); }
  });
  it.each(['version','eof','timeout'])('cleans up on %s', async mode => {
    const {transport} = setup(mode);
    await expect(transport.initialize()).rejects.toBeDefined();
    await transport.close();
  });
});
