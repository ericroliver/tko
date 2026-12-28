import { AuthError } from './errors.js';
import { runCommand, type ExecFn } from './exec.js';
import { parseStoredCredentials, serializeCredentials, type SecretStore } from './store.js';
import type { StoredCredentials } from './types.js';

const SERVICE = 'tko-cli';
const TIMEOUT_MS = 10_000;

/**
 * freedesktop Secret Service backend via `secret-tool` (libsecret), used on
 * Linux with GNOME Keyring/KDE Wallet or any Secret Service provider.
 * The credentials JSON is piped through stdin, never the command line.
 */
export class SecretServiceStore implements SecretStore {
  readonly name = 'secret-service';

  constructor(private readonly exec: ExecFn = runCommand) {}

  async isAvailable(): Promise<boolean> {
    try {
      const result = await this.exec('which', ['secret-tool']);
      return result.status === 0 && result.stdout.trim().length > 0;
    } catch {
      return false;
    }
  }

  async load(profile: string): Promise<StoredCredentials | null> {
    try {
      const result = await this.exec(
        'secret-tool',
        ['lookup', 'service', SERVICE, 'profile', profile],
        { timeoutMs: TIMEOUT_MS }
      );
      // Exit 1 with empty stdout when no matching secret exists.
      if (result.status !== 0 || !result.stdout) return null;
      return parseStoredCredentials(result.stdout.trim());
    } catch {
      // secret-tool missing, or the keyring daemon is unreachable/locked.
      return null;
    }
  }

  async save(profile: string, credentials: StoredCredentials): Promise<void> {
    const result = await this.exec(
      'secret-tool',
      ['store', '--label', `TKO CLI credentials (${profile})`, 'service', SERVICE, 'profile', profile],
      { input: serializeCredentials(credentials), timeoutMs: TIMEOUT_MS }
    );
    if (result.status !== 0) {
      throw new AuthError(
        'no-secure-store',
        `Secret Service write failed: ${result.stderr.trim() || `exit ${result.status}`}`
      );
    }
  }

  async remove(profile: string): Promise<void> {
    const result = await this.exec('secret-tool', ['clear', 'service', SERVICE, 'profile', profile], {
      timeoutMs: TIMEOUT_MS,
    });
    if (result.status !== 0) {
      throw new AuthError(
        'no-secure-store',
        `Secret Service delete failed: ${result.stderr.trim() || `exit ${result.status}`}`
      );
    }
  }
}
