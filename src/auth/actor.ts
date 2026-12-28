/**
 * Actor resolution and alias mapping (TKO 2)
 *
 * Task attribution must come from the verified token, never from caller-supplied
 * fields. Each verified principal maps to a task *actor alias* (the name used in
 * created_by/assigned_to/agent_name) via an administrator-managed map
 * (TKO_AGENT_ALIASES). Keys are the Keycloak subject, or "azp:<clientId>" for
 * service clients.
 *
 * Rules (required mode):
 *  - A principal without an alias mapping cannot act as a task actor
 *    ("unmapped agents denied until registered" — no display-name auto-linking).
 *  - If a legacy caller-supplied actor field is present and differs from the
 *    resolved alias, the request is rejected (spoof prevention) instead of
 *    silently rewriting it.
 *  - legacy-local mode keeps today's behaviour: caller-supplied values pass
 *    through unchanged.
 */

import type { AuthConfig } from './config.js';
import { AuthError, type AuthenticatedPrincipal } from './types.js';
import type { AuthContext } from './context.js';

/** Resolve the alias for a principal from the configured map, if any. */
export function aliasForPrincipal(
  config: AuthConfig,
  principal: AuthenticatedPrincipal | null
): string | undefined {
  if (!principal) return undefined;
  const bySubject = config.agentAliases[principal.subject];
  if (bySubject) return bySubject;
  if (principal.clientId) {
    const byClient = config.agentAliases[`azp:${principal.clientId}`];
    if (byClient) return byClient;
  }
  return undefined;
}

/**
 * Resolve the effective task actor for a request from its AuthContext.
 *
 * @param ctx      per-request auth context (carries mode and resolved alias)
 * @param supplied caller-supplied legacy actor field (may be undefined)
 * @returns the effective actor alias, or undefined in legacy-local mode when
 *          nothing was supplied (services apply their historic defaults)
 * @throws AuthError(403) in required mode when unmapped or mismatched
 */
export function resolveActor(ctx: AuthContext, supplied?: string | null): string | undefined {
  if (ctx.mode === 'legacy-local') {
    return typeof supplied === 'string' && supplied.trim().length > 0 ? supplied.trim() : undefined;
  }

  const alias = ctx.actor;
  if (!alias) {
    throw new AuthError(
      'actor_unmapped',
      'Principal is not mapped to a task actor alias. Ask a TKO administrator to register this identity in TKO_AGENT_ALIASES.',
      403
    );
  }

  if (typeof supplied === 'string' && supplied.trim().length > 0 && supplied.trim() !== alias) {
    throw new AuthError(
      'actor_mismatch',
      `Supplied actor "${supplied.trim()}" does not match the verified identity. Actor fields are set by the server; omit them.`,
      403
    );
  }

  return alias;
}

/**
 * Resolve the effective task actor directly from configuration and principal
 * (used when no AuthContext is available, e.g. unit tests).
 */
export function resolveActorFromConfig(
  config: AuthConfig,
  principal: AuthenticatedPrincipal | null,
  supplied?: string | null
): string | undefined {
  return resolveActor(
    {
      mode: config.mode,
      principal,
      actor: aliasForPrincipal(config, principal) ?? null,
      correlationId: 'direct',
    },
    supplied
  );
}

/**
 * Resolve a *target* agent field (assignment destination). Targets are routing
 * metadata, not credentials — in required mode they are accepted as supplied,
 * and policy decides who may set them (e.g. reassigning someone else's task
 * requires the 'assign' action).
 */
export function resolveTarget(
  config: AuthConfig,
  principal: AuthenticatedPrincipal | null,
  supplied?: string | null
): string | undefined {
  const value = typeof supplied === 'string' && supplied.trim().length > 0 ? supplied.trim() : undefined;
  if (config.mode === 'legacy-local') return value;
  // In required mode an explicit target still needs an authenticated caller —
  // enforced by the action checks that precede this call.
  void principal;
  return value;
}
