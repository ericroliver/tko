import { describe, it, expect } from 'vitest';
import { codeChallengeS256, generateCodeVerifier, generateNonce, generateState } from '../../../src/auth/pkce.js';

describe('PKCE helpers', () => {
  it('generates 43-character base64url verifiers from the unreserved alphabet', () => {
    const verifier = generateCodeVerifier();
    expect(verifier).toMatch(/^[A-Za-z0-9_-]{43}$/);
  });

  it('generates a different verifier on every call', () => {
    expect(generateCodeVerifier()).not.toBe(generateCodeVerifier());
  });

  it('computes the S256 challenge per RFC 7636 appendix B vector', () => {
    // Known test vector from RFC 7636 Appendix B.
    const verifier = 'dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk';
    expect(codeChallengeS256(verifier)).toBe('E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM');
  });

  it('generates unpadded base64url states and nonces', () => {
    for (const value of [generateState(), generateNonce()]) {
      expect(value).toMatch(/^[A-Za-z0-9_-]+$/);
      expect(value.endsWith('=')).toBe(false);
    }
    expect(generateState()).not.toBe(generateState());
    expect(generateNonce()).not.toBe(generateNonce());
  });
});
