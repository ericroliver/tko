/**
 * Auth configuration tests (TKO 1)
 *
 * Covers: mode parsing, fail-closed required-mode validation, audience default,
 * azp allowlist parsing, alias map parsing (JSON + CSV), TINYTASK_* fallback.
 */
import { describe, it, expect } from 'vitest';
import { loadAuthConfig, isLoopbackUrl } from '../../../src/auth/config.js';

describe('loadAuthConfig', () => {
  it('defaults to legacy-local with audience tko-api', () => {
    const config = loadAuthConfig({});
    expect(config.mode).toBe('legacy-local');
    expect(config.issuer).toBe('');
    expect(config.audience).toBe('tko-api');
    expect(config.algorithms).toEqual(['RS256']);
    expect(config.allowedClients).toBeNull();
    expect(config.agentAliases).toEqual({});
    expect(config.allowHttpIssuer).toBe(false);
  });

  it('rejects an unknown auth mode', () => {
    expect(() => loadAuthConfig({ TKO_AUTH_MODE: 'yolo' })).toThrow(/Invalid TKO_AUTH_MODE/);
  });

  it('fails closed in required mode without an issuer', () => {
    expect(() => loadAuthConfig({ TKO_AUTH_MODE: 'required' })).toThrow(
      /refusing to start without an issuer/
    );
  });

  it('accepts required mode with an HTTPS issuer', () => {
    const config = loadAuthConfig({
      TKO_AUTH_MODE: 'required',
      TKO_OIDC_ISSUER: 'https://keycloak.example/realms/enigma-lab',
    });
    expect(config.mode).toBe('required');
    expect(config.issuer).toBe('https://keycloak.example/realms/enigma-lab');
    expect(config.audience).toBe('tko-api');
  });

  it('rejects a malformed issuer URL in required mode', () => {
    expect(() =>
      loadAuthConfig({ TKO_AUTH_MODE: 'required', TKO_OIDC_ISSUER: 'not-a-url' })
    ).toThrow(/not a valid URL/);
  });

  it('rejects a non-HTTPS, non-loopback issuer without the dev flag', () => {
    expect(() =>
      loadAuthConfig({
        TKO_AUTH_MODE: 'required',
        TKO_OIDC_ISSUER: 'http://keycloak.internal.example/realms/lab',
      })
    ).toThrow(/must use HTTPS/);
  });

  it('permits loopback HTTP issuers without the dev flag', () => {
    const config = loadAuthConfig({
      TKO_AUTH_MODE: 'required',
      TKO_OIDC_ISSUER: 'http://127.0.0.1:8081/realms/test',
    });
    expect(config.mode).toBe('required');
    expect(config.allowHttpIssuer).toBe(false);
  });

  it('permits non-HTTPS issuers when TKO_OIDC_ALLOW_HTTP=true', () => {
    const config = loadAuthConfig({
      TKO_AUTH_MODE: 'required',
      TKO_OIDC_ISSUER: 'http://keycloak.internal.example/realms/lab',
      TKO_OIDC_ALLOW_HTTP: 'true',
    });
    expect(config.allowHttpIssuer).toBe(true);
  });

  it('parses the azp allowlist from CSV', () => {
    const config = loadAuthConfig({ TKO_OIDC_ALLOWED_CLIENTS: 'tko-cli, tko-shogun ,' });
    expect(config.allowedClients).toEqual(['tko-cli', 'tko-shogun']);
  });

  it('treats an empty allowlist as not configured', () => {
    expect(loadAuthConfig({}).allowedClients).toBeNull();
    expect(loadAuthConfig({ TKO_OIDC_ALLOWED_CLIENTS: '  ' }).allowedClients).toBeNull();
  });

  it('parses TKO_AGENT_ALIASES as JSON', () => {
    const config = loadAuthConfig({
      TKO_AGENT_ALIASES: JSON.stringify({ 'sub-123': 'alpha', 'azp:tko-cli': 'cli-bot' }),
    });
    expect(config.agentAliases).toEqual({ 'sub-123': 'alpha', 'azp:tko-cli': 'cli-bot' });
  });

  it('parses TKO_AGENT_ALIASES as CSV key=alias pairs', () => {
    const config = loadAuthConfig({
      TKO_AGENT_ALIASES: 'sub-123=alpha, azp:tko-cli=cli-bot',
    });
    expect(config.agentAliases).toEqual({ 'sub-123': 'alpha', 'azp:tko-cli': 'cli-bot' });
  });

  it('rejects malformed alias maps', () => {
    expect(() => loadAuthConfig({ TKO_AGENT_ALIASES: '{not json' })).toThrow(
      /invalid JSON map/
    );
    expect(() => loadAuthConfig({ TKO_AGENT_ALIASES: 'justakey' })).toThrow(
      /expected "<key>=<alias>" entries/
    );
  });

  it('falls back to TINYTASK_* aliases with TKO_* precedence', () => {
    const fallback = loadAuthConfig({ TINYTASK_OIDC_ISSUER: 'https://legacy.example/r' });
    expect(fallback.issuer).toBe('https://legacy.example/r');

    const precedence = loadAuthConfig({
      TKO_OIDC_ISSUER: 'https://new.example/r',
      TINYTASK_OIDC_ISSUER: 'https://legacy.example/r',
    });
    expect(precedence.issuer).toBe('https://new.example/r');
  });

  it('recognizes loopback URLs', () => {
    expect(isLoopbackUrl('http://localhost:8080/r')).toBe(true);
    expect(isLoopbackUrl('http://127.0.0.1:9/r')).toBe(true);
    expect(isLoopbackUrl('https://[::1]:8443/r')).toBe(true);
    expect(isLoopbackUrl('https://keycloak.example/r')).toBe(false);
    expect(isLoopbackUrl('garbage')).toBe(false);
  });
});
