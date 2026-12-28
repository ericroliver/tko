import { describe, it, expect, beforeEach } from 'vitest';
import { clearDiscoveryCache, discoverIssuer, parseIssuerMetadata } from '../../../src/auth/discovery.js';
import { AuthError } from '../../../src/auth/errors.js';
import { ISSUER, TOKEN_ENDPOINT, discoveryResponse, scriptedFetch } from './helpers.js';

describe('issuer discovery', () => {
  beforeEach(() => clearDiscoveryCache());

  it('parses a discovery document into the endpoints the CLI needs', () => {
    const metadata = parseIssuerMetadata(
      {
        issuer: ISSUER,
        token_endpoint: TOKEN_ENDPOINT,
        authorization_endpoint: `${ISSUER}/auth`,
        device_authorization_endpoint: `${ISSUER}/device`,
        code_challenge_methods_supported: ['S256', 'plain'],
      },
      ISSUER
    );
    expect(metadata.issuer).toBe(ISSUER);
    expect(metadata.token_endpoint).toBe(TOKEN_ENDPOINT);
    expect(metadata.authorization_endpoint).toBe(`${ISSUER}/auth`);
    expect(metadata.device_authorization_endpoint).toBe(`${ISSUER}/device`);
    expect(metadata.code_challenge_methods_supported).toEqual(['S256', 'plain']);
  });

  it('rejects documents missing required fields', () => {
    expect(() => parseIssuerMetadata({ issuer: ISSUER }, ISSUER)).toThrow(AuthError);
    expect(() => parseIssuerMetadata(null, ISSUER)).toThrow(AuthError);
  });

  it('rejects an advertised issuer that does not match the requested one', () => {
    expect(() =>
      parseIssuerMetadata({ issuer: 'https://other.example.com/realm', token_endpoint: TOKEN_ENDPOINT }, ISSUER)
    ).toThrow(/Issuer mismatch/);
  });

  it('tolerates trailing-slash differences between requested and advertised issuer', () => {
    const metadata = parseIssuerMetadata(
      { issuer: `${ISSUER}/`, token_endpoint: TOKEN_ENDPOINT },
      ISSUER
    );
    expect(metadata.issuer).toBe(`${ISSUER}/`);
  });

  it('fetches discovery once per issuer and caches per process', async () => {
    const { fetch, calls } = scriptedFetch([discoveryResponse()]);
    const first = await discoverIssuer(ISSUER, fetch);
    const second = await discoverIssuer(ISSUER, fetch);
    expect(second).toBe(first);
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe(`${ISSUER}/.well-known/openid-configuration`);
  });

  it('refuses non-https, non-loopback issuers', async () => {
    const { fetch, calls } = scriptedFetch([]);
    await expect(discoverIssuer('http://idp.example.com/realms/enigma-lab', fetch)).rejects.toThrow(
      /insecure transport/
    );
    expect(calls).toHaveLength(0);
  });

  it('allows loopback http issuers for local development', async () => {
    const { fetch, calls } = scriptedFetch([discoveryResponse('http://localhost:8080/realms/dev')]);
    const metadata = await discoverIssuer('http://localhost:8080/realms/dev', fetch);
    expect(metadata.token_endpoint).toContain('localhost:8080');
    expect(calls).toHaveLength(1);
  });

  it('surfaces HTTP failures and network errors as discovery-failed', async () => {
    const { fetch } = scriptedFetch([new Response('nope', { status: 404 })]);
    await expect(discoverIssuer(ISSUER, fetch)).rejects.toThrow(/HTTP 404/);

    const failing: typeof fetch = async () => {
      throw new Error('ECONNREFUSED');
    };
    await expect(discoverIssuer(ISSUER, failing)).rejects.toThrow(/ECONNREFUSED/);
  });
});
