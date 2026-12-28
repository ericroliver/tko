/**
 * Task authorization policy (TKO 2)
 *
 * Role model (client roles on the TKO audience, e.g. resource_access["tko-api"].roles):
 *   tko-reader  — read everything
 *   tko-worker  — reader + create/update/comment/link/claim own work
 *   tko-manager — worker + cross-agent assignment, queue management, archive
 *   tko-admin   — manager + destructive operations (task deletion)
 *
 * Design rules from the plan:
 *  - Deny unclassified operations by default.
 *  - legacy-local mode allows everything (backwards compatibility); every
 *    decision is still auditable with auth_method 'legacy-local'.
 *  - No realm-role import, no automatic admin entitlement.
 */

import type { AuthContext } from './context.js';
import { AuthError, type AuthenticatedPrincipal } from './types.js';

/** Coarse action classification for routes, tools and resources. */
export type PolicyAction = 'read' | 'write' | 'assign' | 'manage' | 'delete';

/** Role -> allowed actions. Unclassified roles grant nothing. */
export const ROLE_ACTIONS: Record<string, PolicyAction[]> = {
  'tko-reader': ['read'],
  'tko-worker': ['read', 'write'],
  'tko-manager': ['read', 'write', 'assign', 'manage'],
  'tko-admin': ['read', 'write', 'assign', 'manage', 'delete'],
};

/** Compute the action set for a principal (empty set when nothing applies). */
export function actionsForPrincipal(principal: AuthenticatedPrincipal | null): Set<PolicyAction> {
  const actions = new Set<PolicyAction>();
  if (!principal) return actions;
  for (const role of principal.roles) {
    for (const action of ROLE_ACTIONS[role] ?? []) {
      actions.add(action);
    }
  }
  return actions;
}

/** True when the context may perform the action. legacy-local allows all. */
export function isAllowed(ctx: AuthContext, action: PolicyAction): boolean {
  if (ctx.mode === 'legacy-local') return true;
  return actionsForPrincipal(ctx.principal).has(action);
}

/**
 * Assert the context may perform the action; throws a 403 AuthError otherwise.
 * Call sites should respond with 403 and audit the denial.
 */
export function assertAllowed(ctx: AuthContext, action: PolicyAction, resource?: string): void {
  if (isAllowed(ctx, action)) return;
  const roles = ctx.principal?.roles.join(',') || '(none)';
  const suffix = resource ? ` on ${resource}` : '';
  throw new AuthError(
    'access_denied',
    `Access denied: ${action}${suffix} requires a TKO role granting it (principal roles: ${roles})`,
    403
  );
}
