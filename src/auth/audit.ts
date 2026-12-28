/**
 * Append-only identity audit log (TKO 2)
 *
 * Writes verified-identity audit records for task mutations and security
 * denials into the `auth_audit` table. The table has no foreign keys, so task
 * deletion can never erase provenance (unlike task_history).
 *
 * Mutation records are written immediately after the mutation completes on the
 * same synchronous SQLite connection (WAL); a crash between the mutation and
 * the audit insert is possible but bounded to the same process tick. Denied
 * access and 401s are recorded separately and never inside a mutation.
 *
 * Never log bearer tokens, refresh tokens or sensitive request bodies.
 */

import type { DatabaseClient } from '../db/client.js';
import { getDatabase } from '../db/init.js';
import { logger } from '../utils/index.js';
import type { AuthContext } from './context.js';
import type { PolicyAction } from './policy.js';

export type AuditOutcome = 'allow' | 'deny';

export interface AuditEntry {
  outcome: AuditOutcome;
  /** Policy action ('read'|'write'|'assign'|'manage'|'delete') or 'auth'. */
  action: PolicyAction | 'auth';
  resourceType?: string;
  resourceId?: string | number;
  /** Assignment/transfer target when applicable. */
  target?: string;
  /** Human-readable denial/detail note (must not contain credentials). */
  detail?: string;
}

/**
 * Audit writer bound to the database. Safe to call per mutation.
 */
export class AuditLogger {
  private readonly dbProvider: () => DatabaseClient;

  /**
   * @param db the database client, or a provider resolved lazily at write time
   *        (defaults to the process-wide database singleton). A missing or
   *        uninitialized database is logged, never thrown — auditing must not
   *        break task operations.
   */
  constructor(db?: DatabaseClient | (() => DatabaseClient)) {
    this.dbProvider = typeof db === 'function' ? db : () => db ?? getDatabase();
  }

  /**
   * Record a mutation performed under the given auth context.
   * In legacy-local mode the row is marked with auth_method 'legacy-local'
   * (provenance marked unverified per the migration plan).
   */
  recordMutation(ctx: AuthContext, entry: AuditEntry): void {
    this.write(ctx, 'allow', entry);
  }

  /** Record an authorization denial. */
  recordDenial(ctx: AuthContext, entry: AuditEntry): void {
    this.write(ctx, 'deny', entry);
    logger.warn('Access denied', {
      action: entry.action,
      resource: entry.resourceType,
      resourceId: entry.resourceId,
      actor: ctx.actor ?? undefined,
      subject: ctx.principal?.subject,
      correlationId: ctx.correlationId,
      reason: entry.detail,
    });
  }

  /** Record an authentication failure at the boundary (401). */
  recordAuthFailure(detail: string, correlationId?: string): void {
    try {
      this.dbProvider().execute(
        `INSERT INTO auth_audit
           (ts, outcome, action, auth_method, subject, correlation_id, detail)
         VALUES
           (CURRENT_TIMESTAMP, 'deny', 'auth', 'none', NULL, ?, ?)`,
        [correlationId ?? null, detail]
      );
    } catch (error) {
      logger.error('Failed to write auth audit record', {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  private write(ctx: AuthContext, outcome: AuditOutcome, entry: AuditEntry): void {
    const authMethod =
      ctx.mode === 'required' ? 'bearer-keycloak' : 'legacy-local';
    try {
      this.dbProvider().execute(
        `INSERT INTO auth_audit
           (ts, outcome, action, resource_type, resource_id, issuer, subject, client_id,
            kind, actor_alias, target, correlation_id, auth_method, detail)
         VALUES
           (CURRENT_TIMESTAMP, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          outcome,
          entry.action,
          entry.resourceType ?? null,
          entry.resourceId !== undefined ? String(entry.resourceId) : null,
          ctx.principal?.issuer ?? null,
          ctx.principal?.subject ?? null,
          ctx.principal?.clientId ?? null,
          ctx.principal?.kind ?? null,
          ctx.actor ?? null,
          entry.target ?? null,
          ctx.correlationId,
          authMethod,
          entry.detail ?? null,
        ]
      );
    } catch (error) {
      // Auditing must never break the task operation itself.
      logger.error('Failed to write auth audit record', {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
}
