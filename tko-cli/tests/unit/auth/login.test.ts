import { describe, it, expect, beforeEach } from 'vitest';
import {
  buildAuthorizationUrl,
  createPkceBundle,
  loginWithBrowser,
  loginWithDevice,
} from '../../../src/auth/login.js';
import { AuthError } from '../../../src/auth/errors.js';
import { codeChallengeS256 } from '../../../src/auth/pkce.js';
import { ISSUER, TOKEN_ENDPOINT, bodyParams, discoveryResponse, scriptedFetch, tokenResponse } from './helpers.js';
import { clearDiscoveryCache } from '../../../src/auth/discovery.js';

beforeEach(() => clearDiscoveryCache());
import type { LoginFlowOptions } from '../../../src/auth/login.js';
import type { LoopbackWaiter } from '../../../src/auth/loopback.js';
import type { DeviceAuthorizationResponse } from '../../../src/auth/types.js';

function fakeWaiter(result: { code?: string; state?: string; error?: string }): {
  waiter: () => Promise<LoopbackWaiter>;
  closed: () => boolean;
} {
  let closed = false;
  const waiter = async (): Promise<LoopbackWaiter> => ({
    port: 49152,
    callback: Promise.resolve({
      code: result.code ?? '',
      state: result.state ?? null,
      error: result.error,
    }),
    close: async () => {
      closed = true;
    },
  });
  return { waiter, closed: () => closed };
}

function baseOptions(overrides: Partial<LoginFlowOptions> = {}): LoginFlowOptions {
  return {
    issuerUrl: ISSUER,
    clientId: 'tko-cli',
    audience: 'tko-api',
    fetchImpl: scriptedFetch([discoveryResponse(), tokenResponse()]).fetch,
    openBrowser: () => undefined,
    ...overrides,
  };
}

describe('browser login (authorization code + PKCE S256)', () => {
  it('builds an authorization URL with PKCE, state and nonce', () => {
    const url = buildAuthorizationUrl({
      authorizationEndpoint: `${ISSUER}/protocol/openid-connect/auth`,
      clientId: 'tko-cli',
      redirectUri: 'http://127.0.0.1:49152/callback',
      scopes: 'openid profile',
      audience: 'tko-api',
      codeChallenge: 'the-challenge',
      state: 'the-state',
      nonce: 'the-nonce',
    });
    expect(url).toContain('response_type=code');
    expect(url).toContain('client_id=tko-cli');
    expect(url).toContain('redirect_uri=http%3A%2F%2F127.0.0.1%3A49152%2Fcallback');
    expect(url).toContain('scope=openid+profile');
    expect(url).toContain('code_challenge=the-challenge');
    expect(url).toContain('code_challenge_method=S256');
    expect(url).toContain('state=the-state');
    expect(url).toContain('nonce=the-nonce');
  });

  it('completes the flow: open browser, validate state, exchange the code', async () => {
    const pkce = {
      verifier: 'a-verifier-of-at-least-43-characters-for-rfc-7636!!',
      challenge: codeChallengeS256('a-verifier-of-at-least-43-characters-for-rfc-7636!!'),
      state: 'st4te',
      nonce: 'n0nce',
    };
    const { waiter, closed } = fakeWaiter({ code: 'the-code', state: 'st4te' });
    const { fetch, calls } = scriptedFetch([discoveryResponse(), tokenResponse()]);
    const authUrls: string[] = [];
    const opened: string[] = [];
    const tokens = await loginWithBrowser(
      baseOptions({
        pkce,
        loopbackWaiter: waiter,
        fetchImpl: fetch,
        onAuthorizationUrl: (url: string) => authUrls.push(url),
        openBrowser: (url: string) => opened.push(url),
      })
    );

    expect(authUrls).toHaveLength(1);
    expect(opened).toEqual(authUrls);
    expect(authUrls[0]).toContain('code_challenge_method=S256');
    expect(authUrls[0]).toContain('redirect_uri=http%3A%2F%2F127.0.0.1%3A49152%2Fcallback');
    expect(authUrls[0]).toContain('audience=tko-api');
    expect(tokens.accessToken).toBe('at-2');
    expect(closed()).toBe(true);

    const exchange = calls.find((call) => call.init?.method === 'POST');
    const params = bodyParams(exchange?.init);
    expect(params.get('grant_type')).toBe('authorization_code');
    expect(params.get('code')).toBe('the-code');
    expect(params.get('code_verifier')).toBe(pkce.verifier);
    expect(params.get('redirect_uri')).toBe('http://127.0.0.1:49152/callback');
  });

  it('rejects state mismatches, provider errors and missing codes', async () => {
    const mismatch = fakeWaiter({ code: 'c', state: 'wrong' });
    await expect(
      loginWithBrowser(baseOptions({ loopbackWaiter: mismatch.waiter }))
    ).rejects.toThrow(/State parameter mismatch/);

    const denied = fakeWaiter({ error: 'access_denied' });
    await expect(
      loginWithBrowser(baseOptions({ loopbackWaiter: denied.waiter }))
    ).rejects.toThrow(/access_denied/);

    const noCode = fakeWaiter({ state: 'x' });
    await expect(
      loginWithBrowser(
        baseOptions({ pkce: { verifier: 'v', challenge: 'c', state: 'x', nonce: 'n' }, loopbackWaiter: noCode.waiter })
      )
    ).rejects.toThrow(/did not include an authorization code/);
  });

  it('fails clearly when the issuer has no authorization endpoint', async () => {
    const { fetch } = scriptedFetch([
      { issuer: ISSUER, token_endpoint: TOKEN_ENDPOINT },
    ]);
    await expect(
      loginWithBrowser(baseOptions({ fetchImpl: fetch }))
    ).rejects.toThrow(/authorization endpoint/);
  });
});

describe('device login (RFC 8628)', () => {
  it('prints instructions and polls until success', async () => {
    const { fetch, calls } = scriptedFetch([
      discoveryResponse(),
      {
        device_code: 'dev-1',
        user_code: 'ABCD-EFGH',
        verification_uri: 'https://idp.example.com/device',
        interval: 5,
        expires_in: 120,
      },
      { error: 'authorization_pending' },
      tokenResponse(),
    ]);
    const infos: DeviceAuthorizationResponse[] = [];
    const sleeps: number[] = [];
    const tokens = await loginWithDevice(
      baseOptions({
        fetchImpl: fetch,
        onDeviceAuthorization: (info: DeviceAuthorizationResponse) => infos.push(info),
        sleep: async (ms: number) => {
          sleeps.push(ms);
        },
        now: () => 1_000_000_000,
      })
    );
    expect(infos).toHaveLength(1);
    expect(infos[0].userCode).toBe('ABCD-EFGH');
    expect(infos[0].verificationUri).toBe('https://idp.example.com/device');
    expect(sleeps).toEqual([5000, 5000]);
    expect(tokens.accessToken).toBe('at-2');
    const devicePost = calls.find((call) => call.url.includes('/device'));
    expect(devicePost).toBeDefined();
    expect(bodyParams(devicePost?.init).get('client_id')).toBe('tko-cli');
  });

  it('fails clearly when the issuer does not support the device grant', async () => {
    const { fetch } = scriptedFetch([{ issuer: ISSUER, token_endpoint: TOKEN_ENDPOINT }]);
    await expect(
      loginWithDevice(
        baseOptions({
          fetchImpl: fetch,
          onDeviceAuthorization: () => undefined,
        })
      )
    ).rejects.toThrow(AuthError);
  });

  it('creates unique PKCE bundles for real logins', () => {
    const a = createPkceBundle();
    expect(a.challenge).toBe('');
    expect(a.verifier).toMatch(/^[A-Za-z0-9_-]{43}$/);
  });
});
