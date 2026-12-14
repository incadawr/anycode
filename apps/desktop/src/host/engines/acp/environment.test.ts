import { expect, it } from 'vitest';
import { buildAcpChildEnv } from './environment.js';
it('keeps system and OpenCode settings while excluding host and other connection secrets', () => {
  expect(buildAcpChildEnv({ HOME: '/home/user', PATH: '/bin', OPENCODE_CONFIG: '/config', ANYCODE_API_KEY: 'secret', OPENAI_API_KEY: 'secret', HTTP_PROXY: 'secret', CODEX_HOME: '/other' })).toEqual({ HOME: '/home/user', PATH: '/bin', OPENCODE_CONFIG: '/config' });
});
