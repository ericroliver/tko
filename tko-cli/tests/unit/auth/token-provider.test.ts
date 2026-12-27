import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { TokenProvider, isExpiringSoon } from '../../../src/auth/token-provider.js';
import { clearDiscoveryCache } from '../../../src/auth/discovery.js';
import { AuthError } from '../../../src/auth/errors.js';
import {
  FakeSecretStore,
  ISSUER,
  NOW,
  discoveryResponse,
  makeCredentials,
  scriptedFetch,
  tokenResponse,
} from './helpers.js';

describe('token provider', () => {
  const originalEnv = process.env;
  let store: FakeSecretStore;

  beforeEach(() => {
    process.env = { ...originalEnv };
    delete process.env.TKO_ACCESS_TOKEN;
    store = new FakeSecretStore();
    clearDiscoveryCache();
  });

  afterEach(() => {
    process.env = originalEnv;
  });

  it('returns no headers when unauthenticated (legacy/local servers keep working)', async () => {
    const provider = new TokenProvider({ profile: 'default', store, now: () => NOW });
    expect(await provider.getAuthorizationHeaders(new URL('http://localhost:3000/mcp'))).toBeNull();
  });

  it('treats an unreadable store as unauthenticated instead of failing', async () => {
    store.failLoad = true;
    store.entries.set('default', makeCredentials());
    const provider = new TokenProvider({ profile: 'default', store, now: () => NOW });
    expect(await provider.getAuthorizationHeaders(new URL('http://tko.example.com/mcp'))).toBeNull();
  });

  it('prefers the TKO_ACCESS_TOKEN environment variable and never refreshes it', async () => {
    store.entries.set('default', makeCredentials());
    const { fetch, calls } = scriptedFetch([]);
    const provider = new TokenProvider({
      profile: 'default',
      store,
      fetchImpl: fetch,
      now: () => NOW,
      envAccessToken: 'env-token',
    });
    expect(
      await provider.getAuthorizationHeaders(new URL('http://tko.example.com/mcp'))
    ).toEqual({ authorization: 'Bearer env-token' });
    expect(calls).toHaveLength(0); // no discovery, no refresh
    expect(await provider.refreshAfter401(new URL('http://tko.example.com/mcp'))).toBe(false);
    expect(store.saveCalls).toBe(0); // never persisted
  });

  it('sends the stored credential for the bound origin', async () => {
    store.entries.set('default', makeCredentials());
    const provider = new TokenProvider({ profile: 'default', store, now: () => NOW });
    expect(
      await provider.getAuthorizationHeaders(new URL('http://tko.example.com/mcp'))
    ).toEqual({ authorization: 'Bearer at-1' });
  });

  it('refuses to send stored tokens to a different origin (including a different port)', async () => {
    store.entries.set('default', makeCredentials({ origin: 'http://tko.example.com' }));
    const provider = new TokenProvider({ profile: 'default', store, now: () => NOW });
    await expect(
      provider.getAuthorizationHeaders(new URL('http://other.example.com/mcp'))
    ).rejects.toThrow(/bound to http:\/\/tko\.example\.com/);
    await expect(
      provider.getAuthorizationHeaders(new URL('http://tko.example.com:8443/mcp'))
    ).rejects.toThrow(AuthError);
  });

  it('refreshes ~60s before expiry and persists the rotated tokens', async () => {
    store.entries.set('default', makeCredentials({ expiresAt: NOW + 30_000 }));
    const { fetch, calls } = scriptedFetch([discoveryResponse(), tokenResponse()]);
    const provider = new TokenProvider({ profile: 'default', store, fetchImpl: fetch, now: () => NOW });
    expect(await provider.getAuthorizationHeaders(new URL('http://tko.example.com/mcp'))).toEqual({
      authorization: 'Bearer at-2',
    });
    expect(calls).toHaveLength(2); // discovery + token POST
    const refreshed = store.entries.get('default');
    expect(refreshed?.accessToken).toBe('at-2');
    expect(refreshed?.refreshToken).toBe('rt-2');
    expect(refreshed?.expiresAt).toBe(NOW + 300_000);
  });

  it('does not refresh a token that is not close to expiry', async () => {
    store.entries.set('default', makeCredentials({ expiresAt: NOW + 3_600_000 }));
    const { fetch, calls } = scriptedFetch([]);
    const provider = new TokenProvider({ profile: 'default', store, fetchImpl: fetch, now: () => NOW });
    await provider.getAuthorizationHeaders(new URL('http://tko.example.com/mcp'));
    expect(calls).toHaveLength(0);
  });

  it('fails with a clear error instead of falling back to unauthenticated calls', async () => {
    store.entries.set('default', makeCredentials({ expiresAt: NOW + 10_000, refreshToken: 'rt-1' }));
    const { fetch } = scriptedFetch([{ error: 'invalid_grant', error_description: 'expired' }]);
    const provider = new TokenProvider({ profile: 'default', store, fetchImpl: fetch, now: () => NOW });
    await expect(
      provider.getAuthorizationHeaders(new URL('http://tko.example.com/mcp'))
    ).rejects.toThrow(AuthError);
  });

  it('fails when the token expired and no refresh token exists', async () => {
    store.entries.set('default', makeCredentials({ expiresAt: NOW - 1000, refreshToken: undefined }));
    const provider = new TokenProvider({ profile: 'default', store, now: () => NOW });
    await expect(
      provider.getAuthorizationHeaders(new URL('http://tko.example.com/mcp'))
    ).rejects.toThrow(/no refresh token/);
  });

  it('single-flights concurrent refreshes', async () => {
    store.entries.set('default', makeCredentials({ expiresAt: NOW + 1000 }));
    const { fetch, calls } = scriptedFetch([discoveryResponse(), tokenResponse()]);
    const provider = new TokenProvider({ profile: 'default', store, fetchImpl: fetch, now: () => NOW });
    const [a, b] = await Promise.all([
      provider.getAuthorizationHeaders(new URL('http://tko.example.com/mcp')),
      provider.getAuthorizationHeaders(new URL('http://tko.example.com/mcp')),
    ]);
    expect(a).toEqual(b);
    const tokenPosts = calls.filter((call) => call.init?.method === 'POST');
    expect(tokenPosts).toHaveLength(1);
  });

  it('refreshAfter401 forces a refresh even for a seemingly fresh token', async () => {
    store.entries.set('default', makeCredentials({ expiresAt: NOW + 3_600_000 }));
    const { fetch } = scriptedFetch([discoveryResponse(), tokenResponse()]);
    const provider = new TokenProvider({ profile: 'default', store, fetchImpl: fetch, now: () => NOW });
    expect(await provider.refreshAfter401(new URL('http://tko.example.com/mcp'))).toBe(true);
    expect(await provider.getAuthorizationHeaders(new URL('http://tko.example.com/mcp'))).toEqual({
      authorization: 'Bearer at-2',
    });
  });

  it('refreshAfter401 returns false when there is nothing to refresh', async () => {
    const { fetch } = scriptedFetch([]);
    const provider = new TokenProvider({ profile: 'default', store, fetchImpl: fetch, now: () => NOW });
    expect(await provider.refreshAfter401(new URL('http://tko.example.com/mcp'))).toBe(false);
    store.entries.set('default', makeCredentials({ refreshToken: undefined }));
    const provider2 = new TokenProvider({ profile: 'default', store, fetchImpl: fetch, now: () => NOW });
    expect(await provider2.refreshAfter401(new URL('http://tko.example.com/mcp'))).toBe(false);
  });
});

describe('isExpiringSoon', () => {
  it('treats unknown expiry (0) as not expiring and applies the 60s leeway', () => {
    expect(isExpiringSoon(makeCredentials({ expiresAt: 0 }), NOW)).toBe(false);
    expect(isExpiringSoon(makeCredentials({ expiresAt: NOW + 59_000 }), NOW)).toBe(true);
    expect(isExpiringSoon(makeCredentials({ expiresAt: NOW + 61_000 }), NOW)).toBe(false);
    expect(isExpiringSoon(makeCredentials({ expiresAt: NOW - 1 }), NOW)).toBe(true);
  });
});
