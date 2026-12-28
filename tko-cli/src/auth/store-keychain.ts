import { AuthError } from './errors.js';
import { runCommand, type ExecFn } from './exec.js';
import { parseStoredCredentials, serializeCredentials, type SecretStore } from './store.js';
import type { StoredCredentials } from './types.js';

const SERVICE = 'tko-cli';
/** `security delete-generic-password` exit code when the item does not exist. */
const ITEM_NOT_FOUND = 44;

/**
 * macOS Keychain backend via the `security` CLI (generic password items).
 * The credentials JSON is passed as the `-w` password argument; it is visible
 * only to the local process list for the duration of the spawn.
 */
export class KeychainSecretStore implements SecretStore {
  readonly name = 'macos-keychain';

  constructor(private readonly exec: ExecFn = runCommand) {}

  async isAvailable(): Promise<boolean> {
    try {
      const result = await this.exec('which', ['security']);
      return result.status === 0 && result.stdout.trim().length > 0;
    } catch {
      return false;
    }
  }

  async load(profile: string): Promise<StoredCredentials | null> {
    try {
      const result = await this.exec('security', [
        'find-generic-password',
        '-s',
        SERVICE,
        '-a',
        profile,
        '-w',
      ]);
      if (result.status !== 0) return null;
      return parseStoredCredentials(result.stdout.trim());
    } catch {
      // `security` missing or unusable: behave as "no credentials" so legacy
      // unauthenticated usage keeps working.
      return null;
    }
  }

  async save(profile: string, credentials: StoredCredentials): Promise<void> {
    const result = await this.exec('security', [
      'add-generic-password',
      '-U', // update in place when the item already exists
      '-s',
      SERVICE,
      '-a',
      profile,
      '-w',
      serializeCredentials(credentials),
    ]);
    if (result.status !== 0) {
      throw new AuthError(
        'no-secure-store',
        `macOS Keychain write failed: ${result.stderr.trim() || `exit ${result.status}`}`
      );
    }
  }

  async remove(profile: string): Promise<void> {
    const result = await this.exec('security', ['delete-generic-password', '-s', SERVICE, '-a', profile]);
    if (result.status !== 0 && result.status !== ITEM_NOT_FOUND) {
      throw new AuthError(
        'no-secure-store',
        `macOS Keychain delete failed: ${result.stderr.trim() || `exit ${result.status}`}`
      );
    }
  }
}
