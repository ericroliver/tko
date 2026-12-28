import type { StoredCredentials } from '../../../src/auth/types.js';
import type { SecretStore } from '../../../src/auth/store.js';
import type { FetchLike } from '../../../src/auth/types.js';

export const ISSUER = 'https://idp.example.com/realms/enigma-lab';
export const TOKEN_ENDPOINT = `${ISSUER}/protocol/openid-connect/token`;
export const NOW = 1_000_000_000;

/** In-memory SecretStore fake for tests (never spawns a real keychain). */
export class FakeSecretStore implements SecretStore {
  readonly name = 'fake';
  readonly entries = new Map<string, StoredCredentials>();
  loadCalls = 0;
  saveCalls = 0;
  failLoad = false;

  async isAvailable(): Promise<boolean> {
    return true;
  }

  async load(profile: string): Promise<StoredCredentials | null> {
    this.loadCalls++;
    if (this.failLoad) throw new Error('store unavailable');
    return this.entries.get(profile) ?? null;
  }

  async save(profile: string, credentials: StoredCredentials): Promise<void> {
    this.saveCalls++;
    this.entries.set(profile, credentials);
  }

  async remove(profile: string): Promise<void> {
    this.entries.delete(profile);
  }
}

export function makeCredentials(overrides: Partial<StoredCredentials> = {}): StoredCredentials {
  return {
    version: 1,
    profile: 'default',
    issuer: ISSUER,
    clientId: 'tko-cli',
    origin: 'http://tko.example.com',
    accessToken: 'at-1',
    refreshToken: 'rt-1',
    scope: 'openid profile',
    expiresAt: NOW + 3_600_000,
    obtainedAt: NOW - 60_000,
    ...overrides,
  };
}

export function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });
}

export function discoveryResponse(issuer = ISSUER): Response {
  return jsonResponse({
    issuer,
    authorization_endpoint: `${issuer}/protocol/openid-connect/auth`,
    token_endpoint: `${issuer}/protocol/openid-connect/token`,
    device_authorization_endpoint: `${issuer}/protocol/openid-connect/device`,
    code_challenge_methods_supported: ['S256'],
  });
}

export function tokenResponse(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    access_token: 'at-2',
    refresh_token: 'rt-2',
    expires_in: 300,
    scope: 'openid profile',
    token_type: 'Bearer',
    ...overrides,
  };
}

export interface RecordedCall {
  url: string;
  init?: RequestInit;
}

/** Fetch stub that records calls and answers from a scripted queue. */
export function scriptedFetch(responses: Array<unknown | Response>): {
  fetch: FetchLike;
  calls: RecordedCall[];
} {
  const calls: RecordedCall[] = [];
  const fetch: FetchLike = async (url, init) => {
    calls.push({ url: url.toString(), init });
    const next = responses.shift();
    if (next instanceof Response) return next;
    if (next === undefined) throw new Error('scriptedFetch: no response scripted');
    return jsonResponse(next);
  };
  return { fetch, calls };
}

export function bodyParams(init?: RequestInit): URLSearchParams {
  return new URLSearchParams(typeof init?.body === 'string' ? init.body : '');
}
