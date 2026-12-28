/**
 * KeycloakValidator tests (TKO 1)
 *
 * Exercises the real verification path — OIDC discovery, JWKS fetch, RS256
 * signature check, issuer/audience/algorithm pinning, typ/azp checks and
 * role extraction — against a local mock IdP (tests/helpers/mock-idp.ts).
 */
import { describe, it, expect, afterAll } from 'vitest';
import { generateKeyPair, SignJWT, exportJWK } from 'jose';
import { KeycloakValidator } from '../../../src/auth/keycloak-validator.js';
import { loadAuthConfig, type AuthConfig } from '../../../src/auth/config.js';
import { AuthError, type AuthenticatedPrincipal } from '../../../src/auth/types.js';
import { createMockIdp, type MockIdp } from '../../helpers/mock-idp.js';

const idps: MockIdp[] = [];
afterAll(async () => {
  await Promise.all(idps.map((idp) => idp.close()));
});

async function makeIdp(): Promise<MockIdp> {
  const idp = await createMockIdp();
  idps.push(idp);
  return idp;
}

function configFor(idp: MockIdp, extra: Record<string, string> = {}): AuthConfig {
  return loadAuthConfig({
    TKO_AUTH_MODE: 'required',
    TKO_OIDC_ISSUER: idp.issuer,
    ...extra,
  });
}

async function expectAuthError(promise: Promise<unknown>, code?: string, messageRe?: RegExp) {
  try {
    await promise;
    throw new Error('expected the promise to reject');
  } catch (error) {
    expect(error).toBeInstanceOf(AuthError);
    const authError = error as AuthError;
    if (code) expect(authError.code).toBe(code);
    if (messageRe) expect(authError.message).toMatch(messageRe);
  }
}

describe('KeycloakValidator', () => {
  it('accepts a valid RS256 access token and extracts the principal', async () => {
    const idp = await makeIdp();
    const validator = new KeycloakValidator(configFor(idp));
    const token = await idp.sign({
      sub: 'sub-human',
      azp: 'tko-cli',
      preferred_username: 'human.display',
      roles: ['tko-worker'],
    });

    const principal: AuthenticatedPrincipal = await validator.validate(token);
    expect(principal.kind).toBe('user');
    expect(principal.subject).toBe('sub-human');
    expect(principal.issuer).toBe(idp.issuer);
    expect(principal.clientId).toBe('tko-cli');
    expect(principal.username).toBe('human.display');
    expect(principal.roles).toEqual(['tko-worker']);
  });

  it('classifies service-account tokens by preferred_username', async () => {
    const idp = await makeIdp();
    const validator = new KeycloakValidator(configFor(idp));
    const token = await idp.sign({
      sub: 'sa-1',
      azp: 'tko-shogun',
      preferred_username: 'service-account-tko-shogun',
      roles: ['tko-manager'],
    });
    const principal = await validator.validate(token);
    expect(principal.kind).toBe('service');
  });

  it('rejects a token for the wrong audience', async () => {
    const idp = await makeIdp();
    const validator = new KeycloakValidator(configFor(idp));
    const token = await idp.sign({ sub: 's1', audience: 'enigma-api' });
    await expectAuthError(validator.validate(token), 'invalid_token');
  });

  it('rejects a token from a different issuer', async () => {
    const idp = await makeIdp();
    const validator = new KeycloakValidator(configFor(idp));
    const token = await idp.sign({ sub: 's1', iss: 'https://evil.example/realms/x' });
    await expectAuthError(validator.validate(token), 'invalid_token');
  });

  it('rejects an expired token', async () => {
    const idp = await makeIdp();
    const validator = new KeycloakValidator(configFor(idp));
    const token = await idp.sign({ sub: 's1', expires: '-10m' });
    await expectAuthError(validator.validate(token), 'invalid_token', /expired/);
  });

  it('rejects tokens signed with an unpinned algorithm (HS256)', async () => {
    const idp = await makeIdp();
    const validator = new KeycloakValidator(configFor(idp));
    const secret = new TextEncoder().encode('symmetric-secret-not-in-jwks');
    const token = await idp.signRaw(
      { sub: 's1', iss: idp.issuer, aud: 'tko-api', iat: 1, exp: 9999999999 },
      { alg: 'HS256', typ: 'at+jwt' },
      secret
    );
    await expectAuthError(validator.validate(token), 'invalid_token');
  });

  it('rejects tokens with a bad signature (wrong key)', async () => {
    const idp = await makeIdp();
    const validator = new KeycloakValidator(configFor(idp));
    const { privateKey } = await generateKeyPair('RS256');
    const token = await new SignJWT({ sub: 's1' })
      .setProtectedHeader({ alg: 'RS256', kid: 'test-key', typ: 'at+jwt' })
      .setSubject('s1')
      .setIssuer(idp.issuer)
      .setAudience('tko-api')
      .setIssuedAt()
      .setExpirationTime('5m')
      .sign(privateKey);
    await expectAuthError(validator.validate(token), 'invalid_token');
  });

  it('rejects ID tokens — only access tokens are accepted', async () => {
    const idp = await makeIdp();
    const validator = new KeycloakValidator(configFor(idp));
    const token = await idp.sign({ sub: 's1', azp: 'tko-cli', typ: 'ID' });
    await expectAuthError(validator.validate(token), 'invalid_token', /ID token/);
  });

  describe('azp allowlist', () => {
    it('accepts a token whose azp is allowlisted', async () => {
      const idp = await makeIdp();
      const validator = new KeycloakValidator(
        configFor(idp, { TKO_OIDC_ALLOWED_CLIENTS: 'tko-cli,tko-shogun' })
      );
      const token = await idp.sign({ sub: 's1', azp: 'tko-cli' });
      const principal = await validator.validate(token);
      expect(principal.clientId).toBe('tko-cli');
    });

    it('rejects a token from a client outside the allowlist', async () => {
      const idp = await makeIdp();
      const validator = new KeycloakValidator(
        configFor(idp, { TKO_OIDC_ALLOWED_CLIENTS: 'tko-cli' })
      );
      const token = await idp.sign({ sub: 's1', azp: 'uninvited-client' });
      await expectAuthError(validator.validate(token), 'invalid_token', /not authorized/);
    });

    it('rejects a token with no azp when the allowlist is configured', async () => {
      const idp = await makeIdp();
      const validator = new KeycloakValidator(
        configFor(idp, { TKO_OIDC_ALLOWED_CLIENTS: 'tko-cli' })
      );
      const token = await idp.sign({ sub: 's1', roles: ['tko-reader'] });
      await expectAuthError(validator.validate(token), 'invalid_token', /azp/);
    });

    it('does not require azp when no allowlist is configured', async () => {
      const idp = await makeIdp();
      const validator = new KeycloakValidator(configFor(idp));
      const token = await idp.sign({ sub: 's1' });
      const principal = await validator.validate(token);
      expect(principal.clientId).toBeUndefined();
      expect(principal.roles).toEqual([]);
    });
  });

  describe('JWKS pinning and discovery', () => {
    it('rejects a configured JWKS URI from a foreign origin', async () => {
      const idp = await makeIdp();
      const validator = new KeycloakValidator(
        configFor(idp, { TKO_OIDC_JWKS_URI: 'https://keys.other.example/jwks' })
      );
      const token = await idp.sign({ sub: 's1' });
      await expectAuthError(validator.validate(token));
    });

    it('fails closed when discovery is unreachable', async () => {
      const idp = await makeIdp();
      const port = idp.port;
      await idp.close();
      const validator = new KeycloakValidator(
        loadAuthConfig({ TKO_AUTH_MODE: 'required', TKO_OIDC_ISSUER: `http://127.0.0.1:${port}/realms/gone` })
      );
      await expectAuthError(
        validator.validate('not-even-a-jwt'),
        'invalid_request',
        /discovery is unavailable/
      );
    });

    it('validates multiple tokens against the cached JWKS', async () => {
      const idp = await makeIdp();
      const validator = new KeycloakValidator(configFor(idp));
      const first = await validator.validate(
        await idp.sign({ sub: 's1', azp: 'tko-cli', roles: ['tko-reader'] })
      );
      const second = await validator.validate(
        await idp.sign({ sub: 's2', azp: 'tko-cli', roles: ['tko-admin'] })
      );
      expect(first.subject).toBe('s1');
      expect(second.subject).toBe('s2');
      expect(second.roles).toEqual(['tko-admin']);
    });
  });
});
