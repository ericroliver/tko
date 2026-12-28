/**
 * Shared authentication types
 *
 * TKO OIDC boundary — see docs/plans/oidc-implementation-plan.md (TKO 1/TKO 2).
 *
 * Three identity classes are supported by the plan:
 *  - user    : a human principal authenticated by Keycloak (e.g. via tko-cli)
 *  - service : an independent automation client authenticated via Keycloak
 *              client credentials (e.g. tko-shogun)
 *  - (future, TKO 4) Enigma-managed agent delegated credentials
 */


/** Authentication operating mode of the server. */
export type AuthMode = 'required' | 'legacy-local';

/** Coarse principal class resolved from a verified token. */
export type PrincipalKind = 'user' | 'service';

/**
 * A verified caller identity. Only fields asserted by the token issuer
 * (Keycloak) end up here — never caller-supplied metadata.
 */
export interface AuthenticatedPrincipal {
  /** 'user' for human principals, 'service' for client-credentials callers. */
  kind: PrincipalKind;
  /** Token issuer URL (pinned to the configured issuer at validation time). */
  issuer: string;
  /** Stable subject claim — the key used for identity/alias mapping. */
  subject: string;
  /** Authorized party (client id) when present. */
  clientId?: string;
  /** Human-readable display name (preferred_username). Routing metadata only. */
  username?: string;
  /** Client roles granted for the TKO audience (resource_access.<aud>.roles). */
  roles: string[];
  /** OAuth scope claim when present. */
  scope?: string;
  /** Expiration time (epoch seconds). */
  expiresAt?: number;
  /** Token identifier (jti) when present. */
  tokenId?: string;
}

/** Machine-readable auth failure codes surfaced in 401/403 payloads. */
export type AuthErrorCode =
  | 'invalid_request'
  | 'invalid_token'
  | 'insufficient_scope'
  | 'actor_unmapped'
  | 'actor_mismatch'
  | 'access_denied';

/** Error thrown for any authentication or authorization failure. */
export class AuthError extends Error {
  readonly code: AuthErrorCode;
  readonly status: 401 | 403;

  constructor(code: AuthErrorCode, message: string, status: 401 | 403 = 401) {
    super(message);
    this.name = 'AuthError';
    this.code = code;
    this.status = status;
  }
}

/** Express request augmentation for the auth boundary. */
declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      /** Verified principal, or null when running in legacy-local mode. */
      authPrincipal?: AuthenticatedPrincipal | null;
      /** Per-request correlation id used for audit records. */
      correlationId?: string;
    }
  }
}
