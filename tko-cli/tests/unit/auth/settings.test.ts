import { describe, it, expect } from 'vitest';
import { waitForLoopbackCallback } from '../../../src/auth/loopback.js';
import { discoverIssuer } from '../../../src/auth/discovery.js';
import { resolveAuthSettings } from '../../../src/auth/settings.js';
import { clearDiscoveryCache } from '../../../src/auth/discovery.js';
import { ISSUER, discoveryResponse, scriptedFetch } from './helpers.js';

describe('loopback callback listener (real 127.0.0.1 socket)', () => {
  it('answers the OAuth redirect and resolves the callback', async () => {
    clearDiscoveryCache();
    const waiter = await waitForLoopbackCallback(2000);
    const response = await fetch(`http://127.0.0.1:${waiter.port}/callback?code=c1&state=s1`);
    expect(response.status).toBe(200);
    expect(await response.text()).toContain('Login complete');
    expect(await waiter.callback).toEqual({
      code: 'c1',
      state: 's1',
      error: undefined,
      errorDescription: undefined,
    });
    await waiter.close();
  });

  it('propagates provider errors through the callback payload', async () => {
    clearDiscoveryCache();
    const waiter = await waitForLoopbackCallback(2000);
    const response = await fetch(
      `http://127.0.0.1:${waiter.port}/callback?error=access_denied&error_description=nope`
    );
    expect(response.status).toBe(400);
    const callback = await waiter.callback;
    expect(callback.error).toBe('access_denied');
    expect(callback.errorDescription).toBe('nope');
    await waiter.close();
  });
});

describe('resolveAuthSettings precedence', () => {
  const originalEnv = process.env;

  it('prefers overrides > env > config > defaults', () => {
    process.env = { ...originalEnv, TKO_OIDC_ISSUER: 'https://env.example.com/realm' };
    expect(resolveAuthSettings(undefined).issuer).toBe('https://env.example.com/realm');
    expect(resolveAuthSettings({ issuer: 'https://config.example.com/r' }).issuer).toBe(
      'https://env.example.com/realm'
    );
    expect(
      resolveAuthSettings(undefined, { issuer: 'https://cli.example.com/r' }).issuer
    ).toBe('https://cli.example.com/r');
    expect(resolveAuthSettings(undefined).clientId).toBe('tko-cli');
    expect(resolveAuthSettings(undefined).audience).toBe('tko-api');
    expect(resolveAuthSettings({ scope: 'openid,email' }).scope).toBe('openid email');
    process.env = originalEnv;
  });

  it('strips trailing slashes from the issuer', () => {
    process.env = { ...originalEnv };
    delete process.env.TKO_OIDC_ISSUER;
    expect(resolveAuthSettings({ issuer: `${ISSUER}/` }).issuer).toBe(ISSUER);
  });
});

describe('discovery used by login flows', () => {
  it('exposes the device endpoint from metadata', async () => {
    clearDiscoveryCache();
    const { fetch } = scriptedFetch([discoveryResponse()]);
    const metadata = await discoverIssuer(ISSUER, fetch);
    expect(metadata.device_authorization_endpoint).toBe(`${ISSUER}/protocol/openid-connect/device`);
    clearDiscoveryCache();
  });
});
