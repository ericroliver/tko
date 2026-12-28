/**
 * Keycloak JWT access-token validator
 *
 * Security properties (see docs/plans/oidc-implementation-plan.md, Phase 1):
 *  - Algorithms pinned to the configured list (default RS256). Token headers
 *    can never broaden the accepted set (no alg=none, no algorithm confusion).
 *  - Issuer and audience are matched exactly; audience must include the TKO
 *    resource audience (e.g. tko-api) — tokens meant for other resources
 *    (aud=enigma, aud=account) are rejected.
 *  - Discovery metadata is fetched once from the pinned issuer origin and
 *    cached with a bounded TTL; the advertised issuer must equal the
 *    configured issuer and the JWKS URI must share the issuer origin.
 *  - The jose remote JWKS set caches keys and handles kid rotation with a
 *    cooldown; unknown kids re-fetch, unknown keys never verify.
 *  - Authorization party (azp) is checked against the configured allowlist
 *    when one is configured.
 *  - ID tokens (typ=ID) are rejected.
 *  - Every failure is fail-closed and never logged with token material.
 */

import { createRemoteJWKSet, jwtVerify, type JWTPayload } from 'jose';
import { logger } from '../utils/index.js';
import { type AuthConfig } from './config.js';
import { AuthError, type AuthenticatedPrincipal } from './types.js';

interface DiscoveryMetadata {
  issuer: string;
  jwks_uri: string;
}

interface CachedDiscovery {
  metadata: DiscoveryMetadata;
  expiresAt: number;
}

function sameOrigin(a: string, b: string): boolean {
  try {
    const ua = new URL(a);
    const ub = new URL(b);
    return ua.origin === ub.origin;
  } catch {
    return false;
  }
}

function isLoopbackHost(hostname: string): boolean {
  return (
    hostname === 'localhost' ||
    hostname === '127.0.0.1' ||
    hostname === '[::1]' ||
    hostname === '::1'
  );
}

function describeJoseError(error: unknown): { code: 'invalid_token'; message: string } {
  const code = (error as { code?: string })?.code ?? '';
  const message = error instanceof Error ? error.message : String(error);
  switch (code) {
    case 'ERR_JWT_EXPIRED':
      return { code: 'invalid_token', message: 'token is expired' };
    case 'ERR_JWT_CLAIM_VALIDATION_FAILED':
      return { code: 'invalid_token', message: `claim validation failed: ${message}` };
    case 'ERR_JWT_SIGNATURE_VALIDATION_FAILED':
    case 'ERR_JWS_SIGNATURE_VERIFICATION_FAILED':
      return { code: 'invalid_token', message: 'signature verification failed' };
    case 'ERR_JWT_AUDIENCE_VALIDATION_FAILED':
      return { code: 'invalid_token', message: 'token audience is not accepted by this server' };
    case 'ERR_JWT_ISSUER_VALIDATION_FAILED':
      return { code: 'invalid_token', message: 'token issuer is not accepted by this server' };
    default:
      // Never echo raw provider errors — they can contain token fragments.
      return { code: 'invalid_token', message: 'token validation failed' };
  }
}

/**
 * Validates Keycloak-issued access tokens for the TKO audience.
 */
export class KeycloakValidator {
  private readonly config: AuthConfig;
  private discoveryCache: CachedDiscovery | null = null;
  private jwksCache = new Map<string, ReturnType<typeof createRemoteJWKSet>>();

  constructor(config: AuthConfig) {
    this.config = config;
  }

  /**
   * Validate a bearer access token and return the verified principal.
   * Throws AuthError (401) for any validation failure.
   */
  async validate(token: string): Promise<AuthenticatedPrincipal> {
    const jwksUri = await this.resolveJwksUri();
    const jwks = this.getJwks(jwksUri);

    let payload: JWTPayload;
    let typ: string | undefined;
    try {
      const result = await jwtVerify(token, jwks, {
        issuer: this.config.issuer,
        audience: this.config.audience,
        algorithms: [...this.config.algorithms],
        clockTolerance: this.config.clockToleranceSec,
        requiredClaims: ['iss', 'sub', 'exp', 'iat'],
      });
      payload = result.payload;
      typ = result.protectedHeader?.typ;
    } catch (error) {
      const described = describeJoseError(error);
      logger.warn('JWT validation failed', { code: described.code });
      throw new AuthError(described.code, described.message);
    }

    // Reject ID tokens — only access tokens are accepted at this boundary.
    if (typ && typ.toUpperCase() === 'ID') {
      throw new AuthError('invalid_token', 'ID tokens are not accepted; use an access token');
    }

    const azp = typeof payload.azp === 'string' ? payload.azp : undefined;

    // Authorized-party allowlist (independent of audience).
    if (this.config.allowedClients && this.config.allowedClients.length > 0) {
      if (!azp) {
        throw new AuthError('invalid_token', 'token is missing the azp claim');
      }
      if (!this.config.allowedClients.includes(azp)) {
        logger.warn('Rejected token from unauthorized client', { azp });
        throw new AuthError('invalid_token', 'token client is not authorized for this resource');
      }
    }

    // Roles scoped to the TKO audience client — realm roles are intentionally
    // not imported (no broad realm-admin privilege inference).
    const resourceAccess = payload.resource_access as
      | Record<string, { roles?: unknown }>
      | undefined;
    const audRoles = resourceAccess?.[this.config.audience]?.roles;
    const roles = Array.isArray(audRoles) ? audRoles.filter((r): r is string => typeof r === 'string') : [];

    const username = typeof payload.preferred_username === 'string' ? payload.preferred_username : undefined;

    return {
      // Keycloak marks service-account tokens with preferred_username
      // "service-account-<clientId>"; anything else is a human principal.
      kind: username?.startsWith('service-account-') ? 'service' : 'user',
      issuer: this.config.issuer,
      subject: String(payload.sub),
      clientId: azp,
      username,
      roles,
      scope: typeof payload.scope === 'string' ? payload.scope : undefined,
      expiresAt: typeof payload.exp === 'number' ? payload.exp : undefined,
      tokenId: typeof payload.jti === 'string' ? payload.jti : undefined,
    };
  }

  /** Resolve the JWKS URI (pinned override or cached discovery). */
  private async resolveJwksUri(): Promise<string> {
    if (this.config.jwksUri) {
      if (!sameOrigin(this.config.jwksUri, this.config.issuer)) {
        throw new AuthError('invalid_request', 'configured JWKS URI does not share the issuer origin');
      }
      return this.config.jwksUri;
    }

    const now = Date.now();
    if (this.discoveryCache && this.discoveryCache.expiresAt > now) {
      return this.discoveryCache.metadata.jwks_uri;
    }

    const discoveryUrl = `${this.config.issuer.replace(/\/$/, '')}/.well-known/openid-configuration`;
    let metadata: DiscoveryMetadata;
    try {
      const response = await fetch(discoveryUrl, { signal: AbortSignal.timeout(5_000) });
      if (!response.ok) {
        throw new Error(`discovery responded ${response.status}`);
      }
      metadata = (await response.json()) as DiscoveryMetadata;
    } catch (error) {
      logger.warn('OIDC discovery failed', {
        issuer: this.config.issuer,
        error: error instanceof Error ? error.message : String(error),
      });
      // Fail closed — no cached fallback beyond the configured TTL.
      throw new AuthError('invalid_request', 'identity provider discovery is unavailable');
    }

    if (metadata.issuer !== this.config.issuer) {
      logger.warn('Discovery issuer mismatch', { expected: this.config.issuer, got: metadata.issuer });
      throw new AuthError('invalid_request', 'identity provider issuer mismatch');
    }

    const jwksUrl = new URL(metadata.jwks_uri);
    if (!sameOrigin(metadata.jwks_uri, this.config.issuer)) {
      throw new AuthError('invalid_request', 'discovery JWKS URI does not share the issuer origin');
    }
    if (jwksUrl.protocol !== 'https:' && !isLoopbackHost(jwksUrl.hostname) && !this.config.allowHttpIssuer) {
      throw new AuthError('invalid_request', 'JWKS URI must use HTTPS');
    }

    this.discoveryCache = {
      metadata,
      expiresAt: now + this.config.jwksCacheMs,
    };
    return metadata.jwks_uri;
  }

  /** Get (and memoize) the remote JWKS set for a URI. */
  private getJwks(jwksUri: string): ReturnType<typeof createRemoteJWKSet> {
    let jwks = this.jwksCache.get(jwksUri);
    if (!jwks) {
      // jose caches keys internally and re-fetches on unknown kid with a
      // cooldown, providing bounded key rotation behaviour.
      jwks = createRemoteJWKSet(new URL(jwksUri), { cooldownDuration: 30_000 });
      this.jwksCache.set(jwksUri, jwks);
    }
    return jwks;
  }
}
