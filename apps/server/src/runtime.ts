import type { Vault } from '../../desktop/src/main/vault.js';
import type { ProjectPolicy } from './project-policy.js';
import type { ServerConfig } from './config.js';

// TODO integration: replace these structural I-1/I-2 types with A/B exports.
export interface SafeStorageLike {
  isEncryptionAvailable(): boolean;
  encryptString(value: string): Buffer;
  decryptString(value: Buffer): string;
}
export interface SessionRuntimeDeps {
  dataDir: string; settingsPath: string; dbPath: string; hostEntry: string;
  fork: (entry: string, args: string[], opts: { cwd: string; env: NodeJS.ProcessEnv }) => unknown;
  safeStorage: SafeStorageLike; getWindow: () => null; appVersion: string;
  isPackaged: boolean; closeLastRootAllowed: boolean; log: (line: string) => void;
  // TODO B: carry server policy into the runtime before it starts accepting requests.
  serverConfig: ServerConfig;
  vault: Vault;
  projectPolicy: ProjectPolicy;
}
export interface SessionRuntime { manager: unknown; communication: unknown; start(): Promise<void>; shutdown(): Promise<void> }
export type RuntimeFactory = (deps: SessionRuntimeDeps) => SessionRuntime;
export const plaintextStorage: SafeStorageLike = {
  isEncryptionAvailable: () => false,
  encryptString: () => { throw new Error('Encryption unavailable'); },
  decryptString: () => { throw new Error('Encryption unavailable'); },
};
