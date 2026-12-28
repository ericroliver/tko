import { createHash, randomBytes } from 'node:crypto';

function base64url(bytes: Buffer): string {
  return bytes.toString('base64url');
}

/**
 * PKCE code_verifier (RFC 7636 §4.1). 32 random bytes → 43 characters,
 * unreserved base64url alphabet.
 */
export function generateCodeVerifier(): string {
  return base64url(randomBytes(32));
}

/** S256 code_challenge: BASE64URL(SHA256(verifier)) without padding. */
export function codeChallengeS256(verifier: string): string {
  return base64url(createHash('sha256').update(verifier, 'ascii').digest());
}

/** Cryptographically random `state` for the authorization code flow. */
export function generateState(): string {
  return base64url(randomBytes(16));
}

/** Cryptographically random `nonce` for the OpenID Connect flow. */
export function generateNonce(): string {
  return base64url(randomBytes(16));
}
