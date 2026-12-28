import type { StoredCredentials } from './types.js';

/**
 * Backend-neutral interface for native credential storage.
 * Implementations persist the serialized StoredCredentials blob keyed by
 * profile name; nothing is ever written to the profile/config JSON or any
 * plaintext file.
 */
export interface SecretStore {
  readonly name: string;
  /** Whether the backend can run on this machine (helper binary present, etc.). */
  isAvailable(): Promise<boolean>;
  load(profile: string): Promise<StoredCredentials | null>;
  save(profile: string, credentials: StoredCredentials): Promise<void>;
  remove(profile: string): Promise<void>;
}

export function serializeCredentials(credentials: StoredCredentials): string {
  return JSON.stringify(credentials);
}

/**
 * Parses and validates a stored blob. Returns null when the payload is
 * missing required fields or unreadable — the caller then treats the profile
 * as not logged in (a 401 will surface the standard remediation text).
 */
export function parseStoredCredentials(raw: string): StoredCredentials | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch {
    return null;
  }
  if (typeof parsed !== 'object' || parsed === null) return null;
  const value = parsed as Record<string, unknown>;
  if (typeof value.accessToken !== 'string' || value.accessToken.length === 0) return null;
  const optionalString = (input: unknown): string | undefined =>
    typeof input === 'string' && input.length > 0 ? input : undefined;
  const numberOrZero = (input: unknown): number => (typeof input === 'number' ? input : 0);
  return {
    version: 1,
    profile: optionalString(value.profile) ?? '',
    issuer: optionalString(value.issuer) ?? '',
    clientId: optionalString(value.clientId) ?? '',
    origin: optionalString(value.origin) ?? '',
    accessToken: value.accessToken,
    refreshToken: optionalString(value.refreshToken),
    idToken: optionalString(value.idToken),
    scope: optionalString(value.scope),
    expiresAt: numberOrZero(value.expiresAt),
    obtainedAt: numberOrZero(value.obtainedAt),
  };
}

/**
 * Memory-only store used with `--memory-only`. Credentials live in process
 * memory for the lifetime of this CLI invocation only; nothing is persisted.
 */
export class MemorySecretStore implements SecretStore {
  readonly name = 'memory';
  private entries = new Map<string, StoredCredentials>();

  async isAvailable(): Promise<boolean> {
    return true;
  }

  async load(profile: string): Promise<StoredCredentials | null> {
    return this.entries.get(profile) ?? null;
  }

  async save(profile: string, credentials: StoredCredentials): Promise<void> {
    this.entries.set(profile, credentials);
  }

  async remove(profile: string): Promise<void> {
    this.entries.delete(profile);
  }
}
