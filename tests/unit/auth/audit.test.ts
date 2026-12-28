/**
 * AuditLogger tests (TKO 2) — append-only auth_audit provenance records.
 */
import { describe, it, expect, afterAll } from 'vitest';
import { createTestClient, type TestClient } from '../../helpers/test-client.js';
import { AuditLogger } from '../../../src/auth/audit.js';
import { loadAuthConfig } from '../../../src/auth/config.js';
import { createAuthContext, type AuthContext } from '../../../src/auth/context.js';
import type { AuthenticatedPrincipal } from '../../../src/auth/types.js';

let client: TestClient;
afterAll(() => {
  client?.cleanup();
});

function principal(): AuthenticatedPrincipal {
  return {
    kind: 'user',
    issuer: 'https://keycloak.example/realms/test',
    subject: 'sub-human',
    clientId: 'tko-cli',
    username: 'human.display',
    roles: ['tko-worker'],
    expiresAt: 9999999999,
  };
}

function requiredCtx(actor: string | null, correlationId = 'corr-1'): AuthContext {
  const config = loadAuthConfig({
    TKO_AUTH_MODE: 'required',
    TKO_OIDC_ISSUER: 'https://keycloak.example/realms/test',
    TKO_AGENT_ALIASES: 'sub-human=alpha',
  });
  return createAuthContext(config, principal(), correlationId);
}

interface AuditRow {
  ts: string;
  outcome: string;
  action: string;
  resource_type: string | null;
  resource_id: string | null;
  issuer: string | null;
  subject: string | null;
  client_id: string | null;
  kind: string | null;
  actor_alias: string | null;
  target: string | null;
  correlation_id: string | null;
  auth_method: string;
  detail: string | null;
}

function rows(db: TestClient['db']): AuditRow[] {
  return db.query('SELECT * FROM auth_audit ORDER BY id') as unknown as AuditRow[];
}

describe('AuditLogger', () => {
  it('records allowed mutations with verified provenance', () => {
    client = createTestClient();
    const audit = new AuditLogger(client.db);
    const ctx = requiredCtx('alpha');

    audit.recordMutation(ctx, {
      outcome: 'allow',
      action: 'write',
      resourceType: 'task',
      resourceId: 42,
      target: 'beta',
    });

    const all = rows(client.db);
    expect(all).toHaveLength(1);
    const row = all[0];
    expect(row.outcome).toBe('allow');
    expect(row.action).toBe('write');
    expect(row.resource_type).toBe('task');
    expect(String(row.resource_id)).toBe('42');
    expect(row.issuer).toBe('https://keycloak.example/realms/test');
    expect(row.subject).toBe('sub-human');
    expect(row.client_id).toBe('tko-cli');
    expect(row.kind).toBe('user');
    expect(row.actor_alias).toBe('alpha');
    expect(row.target).toBe('beta');
    expect(row.correlation_id).toBe('corr-1');
    expect(row.auth_method).toBe('bearer-keycloak');
    expect(row.ts).toBeTruthy();
  });

  it('marks legacy-local rows so pre-OIDC provenance is identifiable', () => {
    const audit = new AuditLogger(client.db);
    const legacyCtx = createAuthContext(loadAuthConfig({}), null, 'corr-legacy');
    audit.recordMutation(legacyCtx, { outcome: 'allow', action: 'write', resourceType: 'task' });
    const row = rows(client.db).at(-1);
    expect(row?.auth_method).toBe('legacy-local');
    expect(row?.subject).toBeNull();
    expect(row?.correlation_id).toBe('corr-legacy');
  });

  it('records policy denials', () => {
    const audit = new AuditLogger(client.db);
    const ctx = requiredCtx('alpha', 'corr-deny');
    audit.recordDenial(ctx, {
      outcome: 'deny',
      action: 'delete',
      resourceType: 'task:7',
      detail: 'missing role tko-admin',
    });
    const row = rows(client.db).at(-1);
    expect(row?.outcome).toBe('deny');
    expect(row?.action).toBe('delete');
    expect(row?.detail).toContain('tko-admin');
    expect(row?.correlation_id).toBe('corr-deny');
  });

  it('records auth failures (401s) without a principal', () => {
    const audit = new AuditLogger(client.db);
    audit.recordAuthFailure('token signature verification failed', 'corr-401');
    const row = rows(client.db).at(-1);
    expect(row?.outcome).toBe('deny');
    expect(row?.action).toBe('auth');
    expect(row?.subject).toBeNull();
    expect(row?.detail).toContain('signature');
    expect(row?.correlation_id).toBe('corr-401');
  });

  it('never throws when the database is unavailable', () => {
    const audit = new AuditLogger(() => {
      throw new Error('database unavailable');
    });
    const ctx = requiredCtx('alpha');
    expect(() =>
      audit.recordMutation(ctx, { outcome: 'allow', action: 'write', resourceType: 'task' })
    ).not.toThrow();
    expect(() => audit.recordAuthFailure('boom')).not.toThrow();
  });

  it('appends without mutating previous rows', () => {
    const audit = new AuditLogger(client.db);
    const before = rows(client.db).length;
    audit.recordMutation(requiredCtx('alpha', 'corr-2'), {
      outcome: 'allow',
      action: 'read',
      resourceType: 'task',
    });
    const all = rows(client.db);
    expect(all).toHaveLength(before + 1);
    expect(all[0].correlation_id).toBe('corr-1');
  });
});
