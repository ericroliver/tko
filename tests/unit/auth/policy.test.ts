/**
 * Policy tests (TKO 2) — role → action matrix and assertAllowed behaviour.
 */
import { describe, it, expect } from 'vitest';
import {
  ROLE_ACTIONS,
  actionsForPrincipal,
  assertAllowed,
  isAllowed,
  type PolicyAction,
} from '../../../src/auth/policy.js';
import type { AuthContext } from '../../../src/auth/context.js';
import type { AuthenticatedPrincipal } from '../../../src/auth/types.js';

function principal(roles: string[], overrides: Partial<AuthenticatedPrincipal> = {}): AuthenticatedPrincipal {
  return {
    kind: 'user',
    issuer: 'https://idp.example/realms/test',
    subject: 'sub-1',
    clientId: 'tko-cli',
    username: 'someone',
    roles,
    expiresAt: 9999999999,
    ...overrides,
  };
}

function ctx(
  mode: 'required' | 'legacy-local',
  roles: string[],
  actor: string | null = 'alpha'
): AuthContext {
  return {
    mode,
    principal: mode === 'required' ? principal(roles) : null,
    actor,
    correlationId: 'corr-1',
  };
}

const ALL_ACTIONS: PolicyAction[] = ['read', 'write', 'assign', 'manage', 'delete'];

describe('ROLE_ACTIONS matrix', () => {
  it('maps the four client roles to the documented action sets', () => {
    expect(ROLE_ACTIONS['tko-reader']).toEqual(['read']);
    expect(ROLE_ACTIONS['tko-worker']).toEqual(['read', 'write']);
    expect(ROLE_ACTIONS['tko-manager']).toEqual(['read', 'write', 'assign', 'manage']);
    expect(ROLE_ACTIONS['tko-admin']).toEqual(['read', 'write', 'assign', 'manage', 'delete']);
  });

  it('never grants delete outside tko-admin', () => {
    for (const [role, actions] of Object.entries(ROLE_ACTIONS)) {
      if (role !== 'tko-admin') {
        expect(actions).not.toContain('delete');
      }
    }
  });
});

describe('actionsForPrincipal', () => {
  it('unions roles into an action set', () => {
    const actions = actionsForPrincipal(principal(['tko-reader', 'tko-worker']));
    expect(actions.has('read')).toBe(true);
    expect(actions.has('write')).toBe(true);
    expect(actions.has('delete')).toBe(false);
  });

  it('grants nothing for unknown roles', () => {
    const actions = actionsForPrincipal(principal(['mystery-role']));
    expect(actions.size).toBe(0);
  });

  it('grants everything to tko-admin', () => {
    const actions = actionsForPrincipal(principal(['tko-admin']));
    for (const action of ALL_ACTIONS) {
      expect(actions.has(action)).toBe(true);
    }
  });
});

describe('isAllowed / assertAllowed', () => {
  it('allows everything in legacy-local mode', () => {
    const legacy = ctx('legacy-local', []);
    for (const action of ALL_ACTIONS) {
      expect(isAllowed(legacy, action)).toBe(true);
      expect(() => assertAllowed(legacy, action, 'task:1')).not.toThrow();
    }
  });

  it('allows a reader to read but not write', () => {
    const reader = ctx('required', ['tko-reader']);
    expect(isAllowed(reader, 'read')).toBe(true);
    expect(() => assertAllowed(reader, 'read', 'task:1')).not.toThrow();
    expect(isAllowed(reader, 'write')).toBe(false);
  });

  it('allows a worker to write but not assign/manage/delete', () => {
    const worker = ctx('required', ['tko-worker']);
    expect(isAllowed(worker, 'write')).toBe(true);
    expect(isAllowed(worker, 'assign')).toBe(false);
    expect(isAllowed(worker, 'manage')).toBe(false);
    expect(isAllowed(worker, 'delete')).toBe(false);
  });

  it('allows a manager to assign and manage but not delete', () => {
    const manager = ctx('required', ['tko-manager']);
    expect(isAllowed(manager, 'assign')).toBe(true);
    expect(isAllowed(manager, 'manage')).toBe(true);
    expect(isAllowed(manager, 'delete')).toBe(false);
  });

  it('allows an admin to delete', () => {
    expect(isAllowed(ctx('required', ['tko-admin']), 'delete')).toBe(true);
  });

  it('throws AuthError 403 access_denied with action/resource context', () => {
    const reader = ctx('required', ['tko-reader']);
    try {
      assertAllowed(reader, 'delete', 'task:7');
      expect.unreachable('assertAllowed should have thrown');
    } catch (error) {
      expect((error as { code: string }).code).toBe('access_denied');
      expect((error as { status: number }).status).toBe(403);
      expect((error as Error).message).toContain('delete');
      expect((error as Error).message).toContain('task:7');
    }
  });

  it('denies principals with no recognized roles', () => {
    const nobody = ctx('required', []);
    for (const action of ALL_ACTIONS) {
      expect(isAllowed(nobody, action)).toBe(false);
    }
  });
});
