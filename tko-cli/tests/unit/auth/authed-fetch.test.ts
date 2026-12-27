import { describe, it, expect } from 'vitest';
import { createAuthedFetch, canSafelyRetry } from '../../../src/auth/authed-fetch.js';
import { AuthError } from '../../../src/auth/errors.js';
import { normalizeOrigin, type AuthHeaderProvider } from '../../../src/auth/types.js';
import type { RecordedCall } from './helpers.js';

function recordingFetch(
  responses: Array<{ status: number } | 'throw'>
): { fetch: (url: string | URL, init?: RequestInit) => Promise<Response>; calls: RecordedCall[] } {
  const calls: RecordedCall[] = [];
  const fetch = async (url: string | URL, init?: RequestInit) => {
    calls.push({ url: url.toString(), init });
    const next = responses.shift();
    if (next === 'throw') throw new Error('network down');
    return new Response('{}', { status: next?.status ?? 200 });
  };
  return { fetch, calls };
}

function fakeProvider(
  initial: string | null,
  refreshable = false
): AuthHeaderProvider & {
  setToken(token: string): void;
} {
  let token = initial;
  return {
    setToken(next: string): void {
      token = next;
    },
    async getAuthorizationHeaders() {
      return token ? { authorization: `Bearer ${token}` } : null;
    },
    async refreshAfter401() {
      if (!refreshable) return false;
      token = 'fresh-token';
      return true;
    },
  };
}

describe('createAuthedFetch', () => {
  it('adds no Authorization header on the unauthenticated path', async () => {
    const provider = fakeProvider(null);
    const { fetch, calls } = recordingFetch([{ status: 200 }]);
    const authed = createAuthedFetch(provider, fetch);
    const response = await authed('http://localhost:3000/mcp', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{"method":"tools/call"}',
    });
    expect(response.status).toBe(200);
    const headers = new Headers(calls[0].init?.headers);
    expect(headers.get('authorization')).toBeNull();
    expect(headers.get('content-type')).toBe('application/json');
  });

  it('attaches the provider header while preserving existing headers', async () => {
    const provider = fakeProvider('tok-1');
    const { fetch, calls } = recordingFetch([{ status: 200 }]);
    const authed = createAuthedFetch(provider, fetch);
    await authed(new URL('http://tko.example.com/mcp'), {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: '{"method":"initialize"}',
    });
    const headers = new Headers(calls[0].init?.headers);
    expect(headers.get('authorization')).toBe('Bearer tok-1');
    expect(headers.get('accept')).toBe('application/json');
  });

  it('retries a 401 once for the JSON-RPC initialize request after a refresh', async () => {
    let tokenValue = 'stale-token';
    const { fetch, calls } = recordingFetch([{ status: 401 }, { status: 200 }]);
    const authed = createAuthedFetch({
      async getAuthorizationHeaders() {
        return { authorization: `Bearer ${tokenValue}` };
      },
      async refreshAfter401() {
        tokenValue = 'fresh-token';
        return true;
      },
    } as AuthHeaderProvider, fetch);
    const response = await authed('http://tko.example.com/mcp', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
    });
    expect(response.status).toBe(200);
    expect(calls).toHaveLength(2);
    expect(new Headers(calls[0].init?.headers).get('authorization')).toBe('Bearer stale-token');
    expect(new Headers(calls[1].init?.headers).get('authorization')).toBe('Bearer fresh-token');
  });

  it('never retries a 401 on non-idempotent mutations (tool calls)', async () => {
    const provider = fakeProvider('tok-1');
    const { fetch, calls } = recordingFetch([{ status: 401 }]);
    const authed = createAuthedFetch(provider, fetch);
    await expect(
      authed('http://tko.example.com/mcp', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: {} }),
      })
    ).rejects.toThrow(/rejected the request \(HTTP 401\).*tko auth login/s);
    expect(calls).toHaveLength(1);
  });

  it('retries a 401 on GET once, and gives up when refresh is impossible', async () => {
    const provider = fakeProvider('tok-1', true);
    const { fetch, calls } = recordingFetch([{ status: 401 }, { status: 200 }]);
    const authed = createAuthedFetch(provider, fetch);
    const response = await authed('http://tko.example.com/mcp', { method: 'GET' });
    expect(response.status).toBe(200);
    expect(calls).toHaveLength(2);

    const stubborn = fakeProvider('tok-1');
    const once = recordingFetch([{ status: 401 }]);
    const authed2 = createAuthedFetch(stubborn, once.fetch);
    await expect(authed2('http://tko.example.com/mcp', { method: 'GET' })).rejects.toThrow(AuthError);
    expect(once.calls).toHaveLength(1);
  });

  it('throws instead of retrying when a retried request is 401 again', async () => {
    const provider = fakeProvider('tok-1', true);
    const { fetch, calls } = recordingFetch([{ status: 401 }, { status: 401 }]);
    const authed = createAuthedFetch(provider, fetch);
    await expect(authed('http://tko.example.com/mcp', { method: 'DELETE' })).rejects.toThrow(AuthError);
    expect(calls).toHaveLength(2);
  });

  it('returns 401 responses untouched when no token was attached', async () => {
    const provider = fakeProvider(null);
    const { fetch, calls } = recordingFetch([{ status: 401 }]);
    const authed = createAuthedFetch(provider, fetch);
    const response = await authed('http://localhost:3000/mcp', { method: 'GET' });
    expect(response.status).toBe(401);
    expect(calls).toHaveLength(1);
  });

  it('classifies retry safety: GET/DELETE/initialize yes, other POSTs no', () => {
    expect(canSafelyRetry({ method: 'GET' })).toBe(true);
    expect(canSafelyRetry({ method: 'DELETE' })).toBe(true);
    expect(
      canSafelyRetry({ method: 'POST', body: JSON.stringify({ method: 'initialize', id: 1 }) })
    ).toBe(true);
    expect(
      canSafelyRetry({ method: 'POST', body: JSON.stringify({ method: 'tools/call', id: 2 }) })
    ).toBe(false);
    expect(
      canSafelyRetry({
        method: 'POST',
        body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
      })
    ).toBe(false);
    expect(canSafelyRetry(undefined)).toBe(true);
    expect(normalizeOrigin('http://EXAMPLE.com:80/x')).toBe('http://example.com');
  });
});
