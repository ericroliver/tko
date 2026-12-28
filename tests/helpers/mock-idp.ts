/**
 * Mock OIDC identity provider for auth tests.
 *
 * Spins up a local HTTP server that serves:
 *   - /.well-known/openid-configuration  (issuer + jwks_uri discovery doc)
 *   - /jwks                              (RS256 public key set)
 *
 * Tokens are signed with jose (RS256) so KeycloakValidator can exercise its
 * real verification path (discovery, JWKS fetch, signature, claims) without a
 * real Keycloak. Only listens on 127.0.0.1 (loopback issuers are always
 * permitted by loadAuthConfig).
 */
import http from 'http';
import type { AddressInfo } from 'net';
import { generateKeyPair, exportJWK, SignJWT, type KeyLike } from 'jose';

export interface MockIdp {
  /** Issuer URL, e.g. http://127.0.0.1:54321/realms/test */
  issuer: string;
  port: number;
  jwksUri: string;
  /** Sign an RS256 access token for the given principal claims. */
  sign(claims: SignClaims): Promise<string>;
  /** Sign a token with an arbitrary header (e.g. HS256, typ=ID). */
  signRaw(payload: Record<string, unknown>, header: Record<string, unknown>, key: KeyLike | Uint8Key): Promise<string>;
  privateKey: KeyLike;
  close(): Promise<void>;
}

// Uint8Key is not a real jose type; keep the signature permissive.
type Uint8Key = Uint8Array;

export interface SignClaims {
  sub: string;
  azp?: string;
  preferred_username?: string;
  roles?: string[];
  audience?: string | string[];
  expires?: string | number;
  iss?: string;
  typ?: string;
}

export async function createMockIdp(realmPath = '/realms/test'): Promise<MockIdp> {
  const { publicKey, privateKey } = await generateKeyPair('RS256');
  const jwk = await exportJWK(publicKey);
  const jwks = { keys: [{ ...jwk, kid: 'test-key', alg: 'RS256', use: 'sig' }] };

  let issuer = '';
  let jwksUri = '';

  const server = http.createServer((req, res) => {
    if (req.url === `${realmPath}/.well-known/openid-configuration`) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ issuer, jwks_uri: jwksUri }));
      return;
    }
    if (req.url === '/jwks') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(jwks));
      return;
    }
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: 'not_found' }));
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });

  const port = (server.address() as AddressInfo).port;
  issuer = `http://127.0.0.1:${port}${realmPath}`;
  jwksUri = `http://127.0.0.1:${port}/jwks`;

  const close = () =>
    new Promise<void>((resolve) => {
      server.close(() => resolve());
    });

  return {
    issuer,
    port,
    jwksUri,
    privateKey,
    async sign(claims: SignClaims): Promise<string> {
      const jwt = new SignJWT({
        azp: claims.azp,
        preferred_username: claims.preferred_username,
        ...(claims.roles ? { resource_access: { 'tko-api': { roles: claims.roles } } } : {}),
      })
        .setProtectedHeader({ alg: 'RS256', kid: 'test-key', typ: claims.typ ?? 'at+jwt' })
        .setSubject(claims.sub)
        .setIssuer(claims.iss ?? issuer)
        .setAudience(claims.audience ?? 'tko-api')
        .setIssuedAt()
        .setExpirationTime(claims.expires ?? '5m');
      return jwt.sign(privateKey);
    },
    async signRaw(payload, header, key) {
      const jwt = new SignJWT(payload).setProtectedHeader(header as Record<string, string>);
      return jwt.sign(key);
    },
    async close() {
      await close();
    },
  };
}
