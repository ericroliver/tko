/**
 * HTTP auth middleware for the shared TKO boundary
 *
 * Behaviour:
 *  - legacy-local mode: requests proceed unauthenticated (req.authPrincipal = null).
 *    A prominent warning is logged at startup; no data is refused.
 *  - required mode: every request must present `Authorization: Bearer <jwt>`.
 *    Missing/invalid tokens get 401 with an RFC 6750 WWW-Authenticate challenge
 *    including the RFC 9728 resource_metadata URL so MCP/OAuth clients can
 *    discover how to authenticate. Valid tokens set req.authPrincipal.
 *  - Token material is never logged.
 */

import type { NextFunction, Request, RequestHandler, Response } from 'express';
import { v4 as uuidv4 } from 'uuid';
import { logger } from '../utils/index.js';
import { KeycloakValidator } from './keycloak-validator.js';
import { AuthError } from './types.js';
import type { AuthConfig } from './config.js';

/** Paths that never require authentication (metadata/health only — no data). */
export const PUBLIC_PATHS = new Set<string>([
  '/health',
  '/openapi.json',
  '/.well-known/oauth-protected-resource',
]);

/** True when the given request path is public (no auth required). */
export function isPublicPath(pathname: string): boolean {
  return PUBLIC_PATHS.has(pathname);
}

/** Best-effort public base URL for challenge/metadata links. */
export function publicBaseUrl(auth: AuthConfig, req: Request): string {
  if (auth.publicUrl) {
    return auth.publicUrl.replace(/\/$/, '');
  }
  const host = req.get('host') ?? 'localhost';
  const proto = req.protocol === 'https' || req.get('x-forwarded-proto') === 'https' ? 'https' : 'http';
  return `${proto}://${host}`;
}

/** Build the WWW-Authenticate challenge header value. */
function challengeHeader(auth: AuthConfig, req: Request, error?: AuthError): string {
  let value = 'Bearer';
  if (error) {
    const description = error.message.replace(/"/g, "'");
    value += ` error="${error.code}", error_description="${description}"`;
  }
  value += `, resource_metadata="${publicBaseUrl(auth, req)}/.well-known/oauth-protected-resource"`;
  return value;
}

function sendChallenge(auth: AuthConfig, req: Request, res: Response, error?: AuthError): void {
  res
    .status(401)
    .set('WWW-Authenticate', challengeHeader(auth, req, error))
    .json({
      error: error?.code ?? 'invalid_request',
      error_description: error?.message ?? 'authentication required',
    });
}

/**
 * Create the auth middleware for a transport.
 *
 * Mount it in front of everything except the public paths (use
 * {@link isPublicPath} at the mount site) so no data route can be missed.
 */
export function createAuthMiddleware(auth: AuthConfig): RequestHandler {
  if (auth.mode === 'legacy-local') {
    logger.warn(
      '⚠️  AUTHENTICATION DISABLED — running in legacy-local mode ' +
        '(TKO_AUTH_MODE=legacy-local). All HTTP callers are trusted. Do not expose ' +
        'this instance on an untrusted network. Set TKO_AUTH_MODE=required to enable OIDC.'
    );
    return (req: Request, _res: Response, next: NextFunction) => {
      req.authPrincipal = null;
      req.correlationId = req.correlationId ?? uuidv4();
      next();
    };
  }

  const validator = new KeycloakValidator(auth);
  logger.info('🔐 Auth required', {
    issuer: auth.issuer,
    audience: auth.audience,
    allowedClients: auth.allowedClients?.join(',') ?? '(not restricted)',
  });

  return (req: Request, res: Response, next: NextFunction) => {
    req.correlationId = req.correlationId ?? uuidv4();

    const header = req.headers.authorization;
    if (!header || !header.startsWith('Bearer ')) {
      sendChallenge(auth, req, res);
      return;
    }
    const token = header.slice('Bearer '.length).trim();
    if (!token) {
      sendChallenge(auth, req, res);
      return;
    }

    validator
      .validate(token)
      .then((principal) => {
        req.authPrincipal = principal;
        next();
      })
      .catch((error: unknown) => {
        if (error instanceof AuthError) {
          logger.warn('Authentication denied', { code: error.code, path: req.path });
          sendChallenge(auth, req, res, error);
          return;
        }
        // Fail closed on unexpected validator errors.
        logger.error('Unexpected auth middleware error', {
          error: error instanceof Error ? error.message : String(error),
        });
        sendChallenge(auth, req, res, new AuthError('invalid_token', 'token validation failed'));
      });
  };
}
