import { describe, it, expect } from 'vitest';
import { verifyAgainstServer } from '../../../src/auth/verify.js';
import { TokenProvider } from '../../../src/auth/token-provider.js';
import { FakeSecretStore, makeCredentials, NOW } from './helpers.js';

describe('verifyAgainstServer (/api/v1/me contract)', () => {
  it('sends the bearer token and reports the verified identity', async () => {
    const store = new FakeSecretStore();
    store.entries.set('default', makeCredentials({ accessToken: 'at-1' }));
    const provider = new TokenProvider({ profile: 'default', store, now: () => NOW });
    const seen: Array<{ url: string; headers: Record<string, string> }> = [];
    const fetchImpl = async (url: string | URL, init?: RequestInit) => {
      seen.push({ url: url.toString(), headers: Object.fromEntries(new Headers(init?.headers)) });
      return new Response(
        JSON.stringify({
          authenticated: true,
          mode: 'required',
          identity: { kind: 'user', subject: 'sub-1', username: 'alice', roles: ['tko-reader'] },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
    };
    const result = await verifyAgainstServer('http://tko.example.com/mcp', provider, fetchImpl);
    expect(seen[0].url).toBe('http://tko.example.com/api/v1/me');
    expect(seen[0].headers.authorization).toBe('Bearer at-1');
    expect(result.ok).toBe(true);
    expect(result.summary).toContain("user 'alice'");
    expect(result.summary).toContain('tko-reader');
  });

  it('reports 401 rejection with remediation and legacy-local acceptance', async () => {
    const provider = new TokenProvider({
      profile: 'default',
      store: new FakeSecretStore(),
      now: () => NOW,
    });
    const unauthorized = async () => new Response('{}', { status: 401 });
    const rejected = await verifyAgainstServer('http://tko.example.com/mcp', provider, unauthorized);
    expect(rejected.ok).toBe(false);
    expect(rejected.summary).toContain('tko auth login');

    const legacy = async () =>
      new Response(JSON.stringify({ authenticated: false, mode: 'legacy-local' }), { status: 200 });
    const legacyResult = await verifyAgainstServer('http://tko.example.com/mcp', provider, legacy);
    expect(legacyResult.ok).toBe(true);
    expect(legacyResult.summary).toContain('legacy-local');
  });

  it('surfaces origin-binding refusals as verification failures', async () => {
    const store = new FakeSecretStore();
    store.entries.set(
      'default',
      makeCredentials({ origin: 'http://bound.example.com', accessToken: 'at-1' })
    );
    const provider = new TokenProvider({ profile: 'default', store, now: () => NOW });
    const result = await verifyAgainstServer('http://tko.example.com/mcp', provider, async () => {
      throw new Error('should not be called');
    });
    expect(result.ok).toBe(false);
    expect(result.summary).toContain('bound to http://bound.example.com');
  });
});
