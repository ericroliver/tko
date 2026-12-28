/**
 * Transport-neutral AuthContext (TKO 2)
 *
 * A per-request context that carries the verified principal, the resolved task
 * actor alias and a correlation id. It is created at the boundary (HTTP
 * middleware / MCP server factory) and passed explicitly to tool/resource
 * handlers and services — there is no mutable global "current user".
 */

import { randomUUID } from 'crypto';
import type { AuthConfig } from './config.js';
import type { AuthenticatedPrincipal, AuthMode } from './types.js';

export interface AuthContext {
  mode: AuthMode;
  /** Verified principal; null only in legacy-local mode. */
  principal: AuthenticatedPrincipal | null;
  /** Task actor alias resolved for this request; null when unmapped/legacy. */
  actor: string | null;
  /** Correlation id for audit records (one per HTTP request / tool call). */
  correlationId: string;
}

/** Build a context from a request-scoped principal. */
export function createAuthContext(
  config: AuthConfig,
  principal: AuthenticatedPrincipal | null,
  correlationId?: string
): AuthContext {
  const mode = config.mode;
  let actor: string | null = null;
  if (mode === 'required' && principal) {
    const bySubject = config.agentAliases[principal.subject];
    const byClient = principal.clientId ? config.agentAliases[`azp:${principal.clientId}`] : undefined;
    actor = bySubject ?? byClient ?? null;
  }
  return {
    mode,
    principal,
    actor,
    correlationId: correlationId ?? randomUUID(),
  };
}

/** Context used when no auth context exists (e.g. stdio transport). */
export function legacyContext(): AuthContext {
  return {
    mode: 'legacy-local',
    principal: null,
    actor: null,
    correlationId: randomUUID(),
  };
}
