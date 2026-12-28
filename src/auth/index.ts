/**
 * Auth module — TKO OIDC boundary (TKO 1/TKO 2)
 */

export { loadAuthConfig, isLoopbackUrl } from './config.js';
export type { AuthConfig } from './config.js';
export { AuthError } from './types.js';
export type { AuthMode, PrincipalKind, AuthenticatedPrincipal, AuthErrorCode } from './types.js';
export { KeycloakValidator } from './keycloak-validator.js';
export { createAuthMiddleware, isPublicPath, publicBaseUrl } from './middleware.js';
export { protectedResourceMetadata } from './metadata.js';
export { createAuthContext, legacyContext } from './context.js';
export type { AuthContext } from './context.js';
export { assertAllowed, isAllowed, actionsForPrincipal, ROLE_ACTIONS } from './policy.js';
export type { PolicyAction } from './policy.js';
export { resolveActor, resolveActorFromConfig, resolveTarget, aliasForPrincipal } from './actor.js';
export { AuditLogger } from './audit.js';
export type { AuditEntry, AuditOutcome } from './audit.js';
export {
  requestContext,
  requireAction,
  requireActor,
  optionalTarget,
  auditMutation,
} from './request-context.js';
