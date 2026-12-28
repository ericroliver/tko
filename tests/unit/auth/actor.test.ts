/**
 * Actor/alias mapping tests (TKO 2)
 *
 * Rules under test:
 *  - legacy-local: caller-supplied actor passes through unchanged
 *  - required: actor comes from TKO_AGENT_ALIASES (subject or azp:<clientId>)
 *  - unmapped principal → actor_unmapped (403)
 *  - supplied actor differing from the verified alias → actor_mismatch (403)
 *  - targets are routing metadata and are never denied
 */
import { describe, it, expect } from 'vitest';
import { loadAuthConfig } from '../../../src/auth/config.js';
import {
  aliasForPrincipal,
  resolveActor,
  resolveActorFromConfig,
  resolveTarget,
} from '../../../src/auth/actor.js';
import { createAuthContext, type AuthContext } from '../../../src/auth/context.js';
import { AuthError, type AuthenticatedPrincipal } from '../../../src/auth/types.js';

const REQUIRED_CONFIG = loadAuthConfig({
  TKO_AUTH_MODE: 'required',
  TKO_OIDC_ISSUER: 'https://keycloak.example/realms/test',
  TKO_AGENT_ALIASES: 'sub-human=alpha, azp:tko-cli=cli-bot',
});

const LEGACY_CONFIG = loadAuthConfig({});

function principal(overrides: Partial<AuthenticatedPrincipal> = {}): AuthenticatedPrincipal {
  return {
    kind: 'user',
    issuer: 'https://keycloak.example/realms/test',
    subject: 'sub-human',
    clientId: 'tko-cli',
    username: 'human.display',
    roles: ['tko-worker'],
    ...overrides,
  };
}

function requiredCtx(p: AuthenticatedPrincipal | null): AuthContext {
  return createAuthContext(REQUIRED_CONFIG, p, 'corr-1');
}

describe('aliasForPrincipal', () => {
  it('maps by subject first', () => {
    expect(aliasForPrincipal(REQUIRED_CONFIG, principal())).toBe('alpha');
  });

  it('maps by azp:<clientId> when the subject is not registered', () => {
    expect(aliasForPrincipal(REQUIRED_CONFIG, principal({ subject: 'sub-machine' }))).toBe(
      'cli-bot'
    );
  });

  it('returns undefined for unmapped principals', () => {
    expect(
      aliasForPrincipal(REQUIRED_CONFIG, principal({ subject: 'nobody', clientId: undefined }))
    ).toBeUndefined();
  });

  it('returns undefined without a principal', () => {
    expect(aliasForPrincipal(REQUIRED_CONFIG, null)).toBeUndefined();
  });
});

describe('createAuthContext', () => {
  it('resolves the actor at construction time in required mode', () => {
    const context = requiredCtx(principal());
    expect(context.mode).toBe('required');
    expect(context.actor).toBe('alpha');
    expect(context.correlationId).toBe('corr-1');
  });

  it('leaves actor null for unmapped principals in required mode', () => {
    expect(requiredCtx(principal({ subject: 'nobody', clientId: undefined })).actor).toBeNull();
  });

  it('leaves actor null in legacy-local mode', () => {
    const context = createAuthContext(LEGACY_CONFIG, null);
    expect(context.mode).toBe('legacy-local');
    expect(context.actor).toBeNull();
    expect(context.correlationId).toBeTruthy();
  });
});

describe('resolveActor', () => {
  it('passes the supplied actor through in legacy-local mode', () => {
    const context = createAuthContext(LEGACY_CONFIG, null, 'corr');
    expect(resolveActor(context, 'bob')).toBe('bob');
    expect(resolveActor(context, '  bob  ')).toBe('bob');
    expect(resolveActor(context, undefined)).toBeUndefined();
    expect(resolveActor(context, null)).toBeUndefined();
    expect(resolveActor(context, '   ')).toBeUndefined();
  });

  it('returns the verified alias in required mode without a supplied field', () => {
    expect(resolveActor(requiredCtx(principal()))).toBe('alpha');
  });

  it('accepts a supplied actor that matches the verified alias', () => {
    expect(resolveActor(requiredCtx(principal()), 'alpha')).toBe('alpha');
  });

  it('rejects an unmapped principal with actor_unmapped (403)', () => {
    try {
      resolveActor(requiredCtx(principal({ subject: 'nobody', clientId: undefined })), 'alpha');
      expect.unreachable('resolveActor should have thrown');
    } catch (error) {
      expect(error).toBeInstanceOf(AuthError);
      const authError = error as AuthError;
      expect(authError.code).toBe('actor_unmapped');
      expect(authError.status).toBe(403);
      expect(authError.message).toContain('TKO_AGENT_ALIASES');
    }
  });

  it('rejects a spoofed actor with actor_mismatch (403)', () => {
    try {
      resolveActor(requiredCtx(principal()), 'someone-else');
      expect.unreachable('resolveActor should have thrown');
    } catch (error) {
      const authError = error as AuthError;
      expect(authError.code).toBe('actor_mismatch');
      expect(authError.status).toBe(403);
      expect(authError.message).toContain('someone-else');
    }
  });
});

describe('resolveActorFromConfig', () => {
  it('resolves from config + principal directly', () => {
    expect(resolveActorFromConfig(REQUIRED_CONFIG, principal(), 'alpha')).toBe('alpha');
    expect(resolveActorFromConfig(REQUIRED_CONFIG, principal({ subject: 'nobody' }))).toBe(
      'cli-bot'
    );
  });

  it('passes through in legacy mode', () => {
    expect(resolveActorFromConfig(LEGACY_CONFIG, null, 'bob')).toBe('bob');
  });

  it('throws actor_unmapped in required mode when unregistered', () => {
    expect(() =>
      resolveActorFromConfig(
        REQUIRED_CONFIG,
        principal({ subject: 'nobody', clientId: undefined }),
        'alpha'
      )
    ).toThrow(AuthError);
  });
});

describe('resolveTarget', () => {
  it('returns trimmed targets in both modes and never denies', () => {
    expect(resolveTarget(LEGACY_CONFIG, null, '  beta ')).toBe('beta');
    expect(
      resolveTarget(REQUIRED_CONFIG, principal({ subject: 'nobody', clientId: undefined }), 'beta')
    ).toBe('beta');
    expect(resolveTarget(REQUIRED_CONFIG, null, undefined)).toBeUndefined();
    expect(resolveTarget(REQUIRED_CONFIG, null, '   ')).toBeUndefined();
  });
});
