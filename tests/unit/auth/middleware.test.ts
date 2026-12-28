/**
 * Auth middleware tests (TKO 1)
 *
 * Covers: legacy passthrough, 401 challenge format (RFC 6750 + RFC 9728
 * resource_metadata), valid-token pass-through, public path classification and
 * TKO_PUBLIC_MCP_URL override.
 */
import { describe, it, expect, afterAll } from 'vitest';
import express, { type Express } from 'express';
import type { Server as HttpServer } from 'http';
import { createAuthMiddleware, isPublicPath, publicBaseUrl } from '../../../src/auth/middleware.js';
import { loadAuthConfig } from '../../../src/auth/config.js';
import { createMockIdp, type MockIdp } from '../../helpers/mock-idp.js';

const servers: HttpServer[] = [];
afterAll(async () => {
  await Promise.all(servers.map((s) => new Promise<void>((r) => s.close(() => r()))));
});

async function startApp(app: Express): Promise<number> {
  return new Promise((resolve) => {
    const server = app.listen(0, '127.0.0.1', () => {
      servers.push(server);
      resolve((server.address() as { port: number }).port);
    });
  });
}

function probeApp(authConfig: ReturnType<typeof loadAuthConfig>): Express {
  const app = express();
  app.use(createAuthMiddleware(authConfig));
  app.get('/probe', (req, res) => {
    res.json({ auth: req.authPrincipal ?? null, correlationId: req.correlationId ?? null });
  });
  return app;
}

describe('createAuthMiddleware — legacy-local mode', () => {
  it('lets every request through with a null principal', async () => {
    const app = probeApp(loadAuthConfig({}));
    const port = await startApp(app);
    const res = await fetch(`http://127.0.0.1:${port}/probe`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { auth: unknown; correlationId: string };
    expect(body.auth).toBeNull();
    expect(body.correlationId).toBeTruthy();
  });
});

describe('createAuthMiddleware — required mode', () => {
  it('challenges requests without a bearer token (RFC 6750/9728)', async () => {
    const idp = await createMockIdp();
    const app = probeApp(loadAuthConfig({ TKO_AUTH_MODE: 'required', TKO_OIDC_ISSUER: idp.issuer }));
    const port = await startApp(app);

    const res = await fetch(`http://127.0.0.1:${port}/probe`);
    expect(res.status).toBe(401);
    const challenge = res.headers.get('www-authenticate') ?? '';
    expect(challenge.startsWith('Bearer')).toBe(true);
    expect(challenge).toContain(
      `resource_metadata="http://127.0.0.1:${port}/.well-known/oauth-protected-resource"`
    );
    const body = (await res.json()) as { error: string };
    expect(body.error).toBe('invalid_request');
    await idp.close();
  });

  it('challenges invalid tokens with error="invalid_token"', async () => {
    const idp = await createMockIdp();
    const app = probeApp(loadAuthConfig({ TKO_AUTH_MODE: 'required', TKO_OIDC_ISSUER: idp.issuer }));
    const port = await startApp(app);

    const res = await fetch(`http://127.0.0.1:${port}/probe`, {
      headers: { authorization: 'Bearer this-is-not-a-jwt' },
    });
    expect(res.status).toBe(401);
    const challenge = res.headers.get('www-authenticate') ?? '';
    expect(challenge).toContain('error="invalid_token"');
    expect(challenge).toContain('resource_metadata=');
    await idp.close();
  });

  it('accepts a valid token and attaches the principal to the request', async () => {
    const idp = await createMockIdp();
    const app = probeApp(loadAuthConfig({ TKO_AUTH_MODE: 'required', TKO_OIDC_ISSUER: idp.issuer }));
    const port = await startApp(app);

    const token = await idp.sign({
      sub: 'sub-human',
      azp: 'tko-cli',
      preferred_username: 'human.display',
      roles: ['tko-worker'],
    });
    const res = await fetch(`http://127.0.0.1:${port}/probe`, {
      headers: { authorization: `Bearer ${token}` },
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      auth: { subject: string; kind: string; roles: string[] } | null;
      correlationId: string;
    };
    expect(body.auth?.subject).toBe('sub-human');
    expect(body.auth?.kind).toBe('user');
    expect(body.auth?.roles).toEqual(['tko-worker']);
    expect(body.correlationId).toBeTruthy();
    await idp.close();
  });

  it('uses TKO_PUBLIC_MCP_URL for the resource_metadata URL when configured', async () => {
    const idp = await createMockIdp();
    const app = probeApp(
      loadAuthConfig({
        TKO_AUTH_MODE: 'required',
        TKO_OIDC_ISSUER: idp.issuer,
        TKO_PUBLIC_MCP_URL: 'https://tko.example.com',
      })
    );
    const port = await startApp(app);

    const res = await fetch(`http://127.0.0.1:${port}/probe`);
    expect(res.status).toBe(401);
    const challenge = res.headers.get('www-authenticate') ?? '';
    expect(challenge).toContain(
      'resource_metadata="https://tko.example.com/.well-known/oauth-protected-resource"'
    );
    await idp.close();
  });
});

describe('publicBaseUrl', () => {
  it('prefers TKO_PUBLIC_MCP_URL over the request host', () => {
    const config = loadAuthConfig({ TKO_PUBLIC_MCP_URL: 'https://tko.example.com/' });
    const req = {
      get: () => '127.0.0.1:9',
      protocol: 'http',
      headers: {},
    } as unknown as Parameters<typeof publicBaseUrl>[1];
    expect(publicBaseUrl(config, req)).toBe('https://tko.example.com');
  });

  it('falls back to the request host', () => {
    const config = loadAuthConfig({});
    const req = {
      get: (name: string) => (name === 'host' ? 'tko.local:3000' : undefined),
      protocol: 'http',
      headers: {},
    } as unknown as Parameters<typeof publicBaseUrl>[1];
    expect(publicBaseUrl(config, req)).toBe('http://tko.local:3000');
  });
});

describe('isPublicPath', () => {
  it('classifies health, OpenAPI spec and protected-resource metadata as public', () => {
    expect(isPublicPath('/health')).toBe(true);
    expect(isPublicPath('/openapi.json')).toBe(true);
    expect(isPublicPath('/.well-known/oauth-protected-resource')).toBe(true);
  });

  it('keeps data endpoints non-public', () => {
    expect(isPublicPath('/api/v1/tasks')).toBe(false);
    expect(isPublicPath('/mcp')).toBe(false);
    expect(isPublicPath('/api/v1/tasks/1/comments')).toBe(false);
  });
});
