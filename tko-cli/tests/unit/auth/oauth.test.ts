import { describe, it, expect } from 'vitest';
import {
  classifyDevicePollResponse,
  exchangeAuthorizationCode,
  parseDeviceAuthorization,
  parseTokenResponse,
  pollDeviceToken,
  refreshAccessToken,
  requestDeviceAuthorization,
} from '../../../src/auth/oauth.js';
import { AuthError } from '../../../src/auth/errors.js';
import { TOKEN_ENDPOINT, bodyParams, scriptedFetch, tokenResponse } from './helpers.js';

describe('token endpoint helpers', () => {
  it('exchanges an authorization code with PKCE (public client, no secret)', async () => {
    const { fetch, calls } = scriptedFetch([tokenResponse()]);
    const tokens = await exchangeAuthorizationCode(
      {
        tokenEndpoint: TOKEN_ENDPOINT,
        clientId: 'tko-cli',
        code: 'abc',
        redirectUri: 'http://127.0.0.1:49152/callback',
        codeVerifier: 'the-verifier',
        audience: 'tko-api',
      },
      fetch
    );
    expect(tokens.accessToken).toBe('at-2');
    const post = calls[0];
    expect(post.init?.method).toBe('POST');
    const params = bodyParams(post.init);
    expect(params.get('grant_type')).toBe('authorization_code');
    expect(params.get('client_id')).toBe('tko-cli');
    expect(params.get('code')).toBe('abc');
    expect(params.get('code_verifier')).toBe('the-verifier');
    expect(params.get('redirect_uri')).toBe('http://127.0.0.1:49152/callback');
    expect(params.get('audience')).toBe('tko-api');
    expect(params.get('client_secret')).toBeNull();
  });

  it('refreshes with the refresh_token grant and no scope override', async () => {
    const { fetch, calls } = scriptedFetch([tokenResponse()]);
    const tokens = await refreshAccessToken(
      { tokenEndpoint: TOKEN_ENDPOINT, clientId: 'tko-cli', refreshToken: 'rt-1' },
      fetch
    );
    expect(tokens.refreshToken).toBe('rt-2');
    const params = bodyParams(calls[0].init);
    expect(params.get('grant_type')).toBe('refresh_token');
    expect(params.get('refresh_token')).toBe('rt-1');
    expect(params.get('scope')).toBeNull();
  });

  it('turns OAuth error bodies and malformed responses into AuthError', async () => {
    const { fetch } = scriptedFetch([
      { error: 'invalid_grant', error_description: 'code expired' },
    ]);
    await expect(
      refreshAccessToken({ tokenEndpoint: TOKEN_ENDPOINT, clientId: 'c', refreshToken: 'r' }, fetch)
    ).rejects.toThrow(/invalid_grant.*code expired/);

    const nonJson: typeof fetch = async () => new Response('<html>', { status: 200 });
    await expect(
      refreshAccessToken({ tokenEndpoint: TOKEN_ENDPOINT, clientId: 'c', refreshToken: 'r' }, nonJson)
    ).rejects.toThrow(/non-JSON response/);

    expect(() => parseTokenResponse({ foo: 1 }, 'ctx')).toThrow(/no access_token/);
  });
});

describe('device authorization grant', () => {
  it('parses the device authorization response with defaults', () => {
    const info = parseDeviceAuthorization({
      device_code: 'dev-1',
      user_code: 'ABCD-EFGH',
      verification_uri: 'https://idp.example.com/device',
      verification_uri_complete: 'https://idp.example.com/device?code=ABCD-EFGH',
    });
    expect(info.deviceCode).toBe('dev-1');
    expect(info.intervalSeconds).toBe(5);
    expect(info.expiresInSeconds).toBe(600);
    expect(info.verificationUriComplete).toContain('ABCD-EFGH');
  });

  it('requests device authorization with client_id and scope', async () => {
    const { fetch, calls } = scriptedFetch([
      { device_code: 'dev-1', user_code: 'XY', verification_uri: 'https://idp/device', interval: 7, expires_in: 120 },
    ]);
    const info = await requestDeviceAuthorization(
      'https://idp/device',
      { clientId: 'tko-cli', scopes: 'openid profile' },
      fetch
    );
    expect(info.intervalSeconds).toBe(7);
    const params = bodyParams(calls[0].init);
    expect(params.get('client_id')).toBe('tko-cli');
    expect(params.get('scope')).toBe('openid profile');
  });

  it('classifies poll responses (pending, slow_down, denied, expired, success)', () => {
    expect(classifyDevicePollResponse({ error: 'authorization_pending' })).toEqual({
      status: 'pending',
      slowDown: false,
    });
    expect(classifyDevicePollResponse({ error: 'slow_down' })).toEqual({
      status: 'pending',
      slowDown: true,
    });
    expect(classifyDevicePollResponse({ error: 'access_denied' })).toEqual({ status: 'denied' });
    expect(classifyDevicePollResponse({ error: 'expired_token' })).toEqual({ status: 'expired' });
    expect(classifyDevicePollResponse(tokenResponse()).status).toBe('success');
    expect(() => classifyDevicePollResponse({ error: 'boom' })).toThrow(AuthError);
  });

  it('honors the interval and raises it by 5s on slow_down', async () => {
    const { fetch, calls } = scriptedFetch([
      { error: 'authorization_pending' },
      { error: 'slow_down' },
      { error: 'authorization_pending' },
      tokenResponse(),
    ]);
    const sleeps: number[] = [];
    const tokens = await pollDeviceToken(
      {
        tokenEndpoint: TOKEN_ENDPOINT,
        clientId: 'tko-cli',
        deviceCode: 'dev-1',
        initialIntervalMs: 5000,
        deadline: 1_000_000_000 + 600_000,
      },
      fetch,
      async (ms) => {
        sleeps.push(ms);
      },
      () => 1_000_000_000
    );
    expect(tokens.accessToken).toBe('at-2');
    expect(sleeps).toEqual([5000, 5000, 10_000, 10_000]);
    expect(calls).toHaveLength(4);
    expect(bodyParams(calls[0].init).get('grant_type')).toBe(
      'urn:ietf:params:oauth:grant-type:device_code'
    );
  });

  it('aborts on access_denied, expired_token and deadline overrun', async () => {
    const denied = scriptedFetch([{ error: 'access_denied' }]);
    await expect(
      pollDeviceToken(
        {
          tokenEndpoint: TOKEN_ENDPOINT,
          clientId: 'c',
          deviceCode: 'd',
          initialIntervalMs: 1000,
          deadline: 1_000_000_000 + 60_000,
        },
        denied.fetch,
        async () => undefined,
        () => 1_000_000_000
      )
    ).rejects.toThrow(/denied by the user/);

    const expired = scriptedFetch([{ error: 'expired_token' }]);
    await expect(
      pollDeviceToken(
        {
          tokenEndpoint: TOKEN_ENDPOINT,
          clientId: 'c',
          deviceCode: 'd',
          initialIntervalMs: 1000,
          deadline: 1_000_000_000 + 60_000,
        },
        expired.fetch,
        async () => undefined,
        () => 1_000_000_000
      )
    ).rejects.toThrow(/Device code expired/);

    const overrun = scriptedFetch([{ error: 'authorization_pending' }]);
    await expect(
      pollDeviceToken(
        {
          tokenEndpoint: TOKEN_ENDPOINT,
          clientId: 'c',
          deviceCode: 'd',
          initialIntervalMs: 1000,
          deadline: 1_000_000_000,
        },
        overrun.fetch,
        async () => undefined,
        () => 1_000_000_000
      )
    ).rejects.toThrow(/Device code expired/);
  });
});
