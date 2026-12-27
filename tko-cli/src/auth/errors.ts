/** Error codes for the CLI auth modules. */
export type AuthErrorCode =
  | 'no-secure-store'
  | 'discovery-failed'
  | 'login-failed'
  | 'unauthorized'
  | 'refresh-failed'
  | 'origin-mismatch';

/**
 * Authentication error with a stable code. The message is always safe to
 * print: it never contains token material.
 */
export class AuthError extends Error {
  constructor(
    public readonly code: AuthErrorCode,
    message: string
  ) {
    super(message);
    this.name = 'AuthError';
  }
}
