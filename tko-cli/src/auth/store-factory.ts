import { AuthError } from './errors.js';
import { KeychainSecretStore } from './store-keychain.js';
import { SecretServiceStore } from './store-secret-service.js';
import { WindowsCredentialStore } from './store-wincred.js';
import { MemorySecretStore, type SecretStore } from './store.js';

/** Picks the native backend for a platform; null when none is supported. */
export function backendForPlatform(platform: string): SecretStore | null {
  if (platform === 'darwin') return new KeychainSecretStore();
  if (platform === 'linux') return new SecretServiceStore();
  if (platform === 'win32') return new WindowsCredentialStore();
  return null;
}

/**
 * Strict store selection used by `tko auth login` when it needs to WRITE
 * credentials. Refuses to store tokens in plaintext or in the profile JSON:
 * when no native backend is available the user must explicitly pass
 * `--memory-only`.
 */
export async function openSecretStoreForWrite(options: {
  memoryOnly?: boolean;
  platform?: string;
}): Promise<SecretStore> {
  if (options.memoryOnly) return new MemorySecretStore();
  const store = backendForPlatform(options.platform ?? process.platform);
  if (!store || !(await store.isAvailable())) {
    throw new AuthError(
      'no-secure-store',
      'No secure credential storage is available on this machine ' +
        '(tried: macOS Keychain, Secret Service via secret-tool, Windows Credential Manager). ' +
        'TKO never stores tokens in the profile config or any plaintext file. ' +
        'Install a supported backend, or re-run `tko auth login --memory-only` to keep the ' +
        'token in process memory only (it is lost when the CLI exits).'
    );
  }
  return store;
}

/**
 * Lenient store selection used at connect time. Returns the platform backend
 * without probing availability — a missing helper binary surfaces as "no
 * stored credentials" inside the token provider, so legacy unauthenticated
 * usage against local servers is never broken by a missing store.
 */
export function openSecretStoreForRead(platform: string = process.platform): SecretStore | null {
  return backendForPlatform(platform);
}
