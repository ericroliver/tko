/**
 * HTTP boundary helpers shared by the REST router
 *
 * These helpers turn an authenticated Express request into an AuthContext and
 * enforce policy/actor rules with consistent 401/403 responses. They are
 * no-ops for behaviour in legacy-local mode (everything allowed, actor fields
 * pass through unchanged).
 */

import type { Request, Response } from 'express';
import type { AuthConfig } from './config.js';
import { createAuthContext, type AuthContext } from './context.js';
import { resolveActor, resolveTarget } from './actor.js';
import { assertAllowed, type PolicyAction } from './policy.js';
import { AuditLogger, type AuditEntry } from './audit.js';
import { AuthError, type AuthenticatedPrincipal } from './types.js';

// resolveActor(ctx, supplied) is the ctx-based resolver; the config-based
// variant is re-exported for direct callers/tests.
export { resolveActorFromConfig } from './actor.js';

/** Build the per-request AuthContext (never null — legacy contexts included). */
export function requestContext(req: Request, config: AuthConfig): AuthContext {
  return createAuthContext(config, req.authPrincipal ?? null, req.correlationId);
}

/** Respond with a consistent 403 body for an AuthError. */
function respondAuthError(res: Response, error: AuthError): void {
  res.status(error.status).json({ error: error.code, error_description: error.message });
}

/**
 * Enforce a policy action for the request. Returns the AuthContext when
 * allowed; responds 403 and returns null otherwise.
 */
export function requireAction(
  req: Request,
  res: Response,
  config: AuthConfig,
  audit: AuditLogger | undefined,
  action: PolicyAction,
  resource?: string
): AuthContext | null {
  const ctx = requestContext(req, config);
  try {
    assertAllowed(ctx, action, resource);
    return ctx;
  } catch (error) {
    if (error instanceof AuthError) {
      if (audit) {
        audit.recordDenial(ctx, {
          outcome: 'deny',
          action,
          resourceType: resource,
          detail: error.message,
        });
      }
      respondAuthError(res, error);
      return null;
    }
    throw error;
  }
}

/**
 * Resolve the effective task actor for a mutation. Returns:
 *  - the actor string (required mode: verified alias; legacy mode: supplied value)
 *  - undefined when nothing was supplied (legacy defaults apply)
 *  - null when the request was denied (response already sent)
 */
export function requireActor(
  req: Request,
  res: Response,
  ctx: AuthContext,
  audit: AuditLogger | undefined,
  supplied?: string | null
): string | undefined | null {
  try {
    return resolveActor(ctx, supplied);
  } catch (error) {
    if (error instanceof AuthError) {
      if (audit) {
        audit.recordDenial(ctx, {
          outcome: 'deny',
          action: 'write',
          detail: error.message,
        });
      }
      respondAuthError(res, error);
      return null;
    }
    throw error;
  }
}

/**
 * Resolve an assignment target field. Never denies (targets are routing
 * metadata); returns the supplied value trimmed or undefined.
 */
export function optionalTarget(
  config: AuthConfig,
  principal: AuthenticatedPrincipal | null,
  supplied?: string | null
): string | undefined {
  return resolveTarget(config, principal, supplied);
}

/** Write a success audit record for a completed mutation. */
export function auditMutation(
  audit: AuditLogger | undefined,
  ctx: AuthContext,
  entry: AuditEntry
): void {
  audit?.recordMutation(ctx, entry);
}
