/** Shared types for TKO CLI OAuth/OIDC support (OIDC plan Phase 3). */

/**
 * Normalized origin (scheme + host + effective port) used for
 * credential-to-server binding. URL.origin lowercases the host and drops
 * default ports, so `http://EXAMPLE.com:80` === `http://example.com`.
 */
export function normalizeOrigin(input: string | URL): string {
  const url = input instanceof URL ? input : new URL(input);
  return url.origin;
}

/** Metadata from `{issuer}/.well-known/openid-configuration`. */
export interface IssuerMetadata {
  issuer: string;
  authorization_endpoint?: string;
  token_endpoint: string;
  device_authorization_endpoint?: string;
  code_challenge_methods_supported?: string[];
}

/** A successful OAuth token response, normalized. */
export interface TokenSet {
  accessToken: string;
  refreshToken?: string;
  idToken?: string;
  scope?: string;
  /** Seconds until expiry as reported by the server; absent = unknown. */
  expiresIn?: number;
}

/**
 * Credentials persisted in the OS secret store, keyed by profile name.
 * Tokens are NEVER written to the profile/config JSON — only this sealed
 * record goes into Keychain / Secret Service / Credential Manager.
 * The issuer, clientId and origin are recorded so tokens are never replayed
 * against a different identity provider or TKO server.
 */
export interface StoredCredentials {
  version: 1;
  profile: string;
  /** Issuer the credentials were obtained from (bound). */
  issuer: string;
  /** OAuth client id the credentials were issued to (bound). */
  clientId: string;
  /** TKO server origin the credentials are bound to. */
  origin: string;
  accessToken: string;
  refreshToken?: string;
  idToken?: string;
  scope?: string;
  /** Epoch ms when the access token expires; 0 = unknown. */
  expiresAt: number;
  /** Epoch ms when the credentials were obtained. */
  obtainedAt: number;
}

/** Response from an OAuth device authorization endpoint (RFC 8628 §3.2). */
export interface DeviceAuthorizationResponse {
  deviceCode: string;
  userCode: string;
  verificationUri: string;
  verificationUriComplete?: string;
  intervalSeconds: number;
  expiresInSeconds: number;
}

/** Minimal fetch contract used across the auth modules (matches MCP SDK). */
export type FetchLike = (url: string | URL, init?: RequestInit) => Promise<Response>;

/** Provider of Authorization headers for outgoing TKO requests. */
export interface AuthHeaderProvider {
  /**
   * Returns the headers to attach for a request to `target`, or null when the
   * CLI is unauthenticated (legacy/local servers must keep working as before).
   */
  getAuthorizationHeaders(target: URL): Promise<Record<string, string> | null>;
  /**
   * Force a credential refresh after a 401 response (single-flight).
   * Returns true when a fresh credential is now available and the request may
   * be retried; false when no retry is possible (explicit env token, no
   * refresh token, or refresh failure).
   */
  refreshAfter401(target: URL): Promise<boolean>;
}
