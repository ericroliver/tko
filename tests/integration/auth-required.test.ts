/**
 * TKO 1/2 integration tests — the OIDC auth boundary end to end.
 *
 * Starts the real Streamable HTTP + SSE transports against a local mock IdP
 * (real RS256 crypto) in TKO_AUTH_MODE=required, plus a legacy-local server to
 * prove default behaviour is unchanged. Acceptance matrix from the plan:
 *   - public paths (health/openapi/metadata) reachable unauthenticated
 *   - 401 challenges with WWW-Authenticate + resource_metadata
 *   - /api/v1/me identity reporting
 *   - server-resolved actor (alias) overwrites caller-supplied fields
 *   - unmapped principals denied for mutations; spoofed actor denied
 *   - role policy enforced (reader cannot write)
 *   - auth_audit rows for mutations and denials
 *   - SSE session identity binding
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import type { Server as HttpServer } from 'http';
import { createTestClient, type TestClient } from '../helpers/test-client.js';
import { startStreamableHttpServer } from '../../src/server/streamable-http.js';
import { startSseServer } from '../../src/server/sse.js';
import { AuditLogger } from '../../src/auth/audit.js';
import { loadAuthConfig } from '../../src/auth/config.js';
import { createMockIdp, type MockIdp } from '../helpers/mock-idp.js';

const REQUIRED_PORT = 4181;
const LEGACY_PORT = 4182;
const SSE_PORT = 4183;
const REQUIRED = `http://127.0.0.1:${REQUIRED_PORT}`;
const LEGACY = `http://127.0.0.1:${LEGACY_PORT}`;
const SSE = `http://127.0.0.1:${SSE_PORT}`;

let client: TestClient;
let idp: MockIdp;
let servers: HttpServer[] = [];
let workerToken = '';
let workerToken2 = '';
let readerToken = '';
let adminToken = '';
let strangerToken = '';

interface MeResponse {
  authenticated: boolean;
  mode: string;
  identity?: {
    kind: string;
    subject: string;
    issuer: string;
    clientId?: string;
    username?: string;
    roles: string[];
    alias: string | null;
    actions: string[];
    expiresAt?: number;
  };
}

function mcpInitialize(): { headers: Record<string, string>; body: string } {
  return {
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2024-11-05',
        capabilities: {},
        clientInfo: { name: 'auth-integration-test', version: '1.0' },
      },
    }),
  };
}

beforeAll(async () => {
  client = createTestClient();
  idp = await createMockIdp();

  const auth = loadAuthConfig({
    TKO_AUTH_MODE: 'required',
    TKO_OIDC_ISSUER: idp.issuer,
    TKO_AGENT_ALIASES: 'agent-sub=alpha, agent-sub-2=beta',
  });
  const audit = new AuditLogger(client.db);

  servers.push(
    await startStreamableHttpServer(
      client.taskService,
      client.commentService,
      client.linkService,
      client.queueService,
      { port: REQUIRED_PORT, host: '127.0.0.1', auth, audit }
    )
  );
  servers.push(
    await startStreamableHttpServer(
      client.taskService,
      client.commentService,
      client.linkService,
      client.queueService,
      { port: LEGACY_PORT, host: '127.0.0.1', audit }
    )
  );
  servers.push(
    await startSseServer(client.taskService, client.commentService, client.linkService, client.queueService, {
      port: SSE_PORT,
      host: '127.0.0.1',
      auth,
      audit,
    })
  );

  workerToken = await idp.sign({
    sub: 'agent-sub',
    azp: 'tko-cli',
    preferred_username: 'agent.one',
    roles: ['tko-worker'],
  });
  workerToken2 = await idp.sign({
    sub: 'agent-sub-2',
    azp: 'tko-cli',
    preferred_username: 'agent.two',
    roles: ['tko-worker'],
  });
  readerToken = await idp.sign({
    sub: 'agent-sub',
    azp: 'tko-cli',
    preferred_username: 'agent.one',
    roles: ['tko-reader'],
  });
  adminToken = await idp.sign({
    sub: 'agent-sub',
    azp: 'tko-cli',
    preferred_username: 'agent.one',
    roles: ['tko-admin'],
  });
  strangerToken = await idp.sign({
    sub: 'stranger-sub',
    azp: 'unknown-client',
    preferred_username: 'stranger',
    roles: ['tko-admin'],
  });
});

afterAll(async () => {
  for (const server of servers) {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  servers = [];
  await idp.close();
  client.cleanup();
});

describe('public endpoints (no token required)', () => {
  it('serves /health unauthenticated', async () => {
    const res = await fetch(`${REQUIRED}/health`);
    expect(res.status).toBe(200);
  });

  it('serves the OpenAPI spec with bearer security scheme and 401 responses', async () => {
    const res = await fetch(`${REQUIRED}/openapi.json`);
    expect(res.status).toBe(200);
    const spec = (await res.json()) as {
      security?: Array<Record<string, string[]>>;
      components: {
        securitySchemes?: Record<string, { type: string; scheme: string }>;
      };
      paths: Record<string, Record<string, { responses: Record<string, unknown> }>>;
    };
    expect(spec.components.securitySchemes?.bearerAuth?.scheme).toBe('bearer');
    expect(spec.security).toEqual([{ bearerAuth: [] }]);
    expect(spec.paths['/api/v1/me']).toBeTruthy();
    // Every documented operation carries 401/403 responses.
    const listOp = spec.paths['/api/v1/tasks'].get;
    expect(listOp.responses['401']).toBeTruthy();
    expect(listOp.responses['403']).toBeTruthy();
    const createOp = spec.paths['/api/v1/tasks'].post;
    expect(createOp.responses['401']).toBeTruthy();
  });

  it('serves RFC 9728 protected resource metadata', async () => {
    const res = await fetch(`${REQUIRED}/.well-known/oauth-protected-resource`);
    expect(res.status).toBe(200);
    const doc = (await res.json()) as {
      resource: string;
      authorization_servers: string[];
      bearer_methods_supported: string[];
    };
    expect(doc.resource).toBe(`${REQUIRED}/mcp`);
    expect(doc.authorization_servers).toEqual([idp.issuer]);
    expect(doc.bearer_methods_supported).toContain('header');
  });
});

describe('401 challenges on protected endpoints', () => {
  it('challenges unauthenticated MCP initialize calls', async () => {
    const { headers, body } = mcpInitialize();
    const res = await fetch(`${REQUIRED}/mcp`, { method: 'POST', headers, body });
    expect(res.status).toBe(401);
    const challenge = res.headers.get('www-authenticate') ?? '';
    expect(challenge).toContain('Bearer');
    expect(challenge).toContain(
      `resource_metadata="${REQUIRED}/.well-known/oauth-protected-resource"`
    );
  });

  it('challenges unauthenticated REST reads', async () => {
    const res = await fetch(`${REQUIRED}/api/v1/tasks`);
    expect(res.status).toBe(401);
    expect(res.headers.get('www-authenticate')).toContain('Bearer');
  });

  it('challenges invalid tokens on REST endpoints', async () => {
    const res = await fetch(`${REQUIRED}/api/v1/tasks`, {
      headers: { authorization: 'Bearer garbage-token' },
    });
    expect(res.status).toBe(401);
    expect(res.headers.get('www-authenticate')).toContain('error="invalid_token"');
  });
});

describe('authenticated access (required mode)', () => {
  it('accepts a valid token for an MCP initialize call', async () => {
    const { headers, body } = mcpInitialize();
    const res = await fetch(`${REQUIRED}/mcp`, {
      method: 'POST',
      headers: { ...headers, authorization: `Bearer ${workerToken}` },
      body,
    });
    expect(res.status).toBe(200);
  });

  it('reports verified identity from /api/v1/me', async () => {
    const res = await fetch(`${REQUIRED}/api/v1/me`, {
      headers: { authorization: `Bearer ${workerToken}` },
    });
    expect(res.status).toBe(200);
    const me = (await res.json()) as MeResponse;
    expect(me.authenticated).toBe(true);
    expect(me.mode).toBe('required');
    expect(me.identity?.subject).toBe('agent-sub');
    expect(me.identity?.kind).toBe('user');
    expect(me.identity?.alias).toBe('alpha');
    expect(me.identity?.roles).toEqual(['tko-worker']);
    expect(me.identity?.actions).toEqual(['read', 'write']);
  });

  it('creates a task with the server-resolved actor, ignoring client control', async () => {
    const res = await fetch(`${REQUIRED}/api/v1/tasks`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${workerToken}` },
      body: JSON.stringify({ title: 'auth-boundary task' }),
    });
    expect(res.status).toBe(201);
    const task = (await res.json()) as { id: number; created_by: string };
    expect(task.created_by).toBe('alpha');
  });

  it('rejects a spoofed actor that does not match the verified alias', async () => {
    const res = await fetch(`${REQUIRED}/api/v1/tasks`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${workerToken}` },
      body: JSON.stringify({ title: 'spoofed', created_by: 'someone-else' }),
    });
    expect(res.status).toBe(403);
    const body = (await res.json()) as { error: string };
    expect(body.error).toBe('actor_mismatch');
  });

  it('denies mutations for unmapped principals', async () => {
    const res = await fetch(`${REQUIRED}/api/v1/tasks`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${strangerToken}` },
      body: JSON.stringify({ title: 'stranger task', created_by: 'stranger' }),
    });
    expect(res.status).toBe(403);
    const body = (await res.json()) as { error: string };
    expect(body.error).toBe('actor_unmapped');
  });

  it('enforces role policy — a reader cannot create tasks', async () => {
    const res = await fetch(`${REQUIRED}/api/v1/tasks`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${readerToken}` },
      body: JSON.stringify({ title: 'reader task' }),
    });
    expect(res.status).toBe(403);
    const body = (await res.json()) as { error: string };
    expect(body.error).toBe('access_denied');
  });

  it('allows an admin to delete tasks', async () => {
    const created = await fetch(`${REQUIRED}/api/v1/tasks`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${workerToken}` },
      body: JSON.stringify({ title: 'to delete' }),
    });
    const task = (await created.json()) as { id: number };
    const res = await fetch(`${REQUIRED}/api/v1/tasks/${task.id}`, {
      method: 'DELETE',
      headers: { authorization: `Bearer ${adminToken}` },
    });
    expect(res.status).toBe(200);
  });

  it('writes audit rows for mutations and denials', async () => {
    const mutations = client.db.query(
      "SELECT * FROM auth_audit WHERE subject = 'agent-sub' AND outcome = 'allow' AND auth_method = 'bearer-keycloak'"
    ) as Array<{ action: string; actor_alias: string | null; resource_type: string | null }>;
    expect(mutations.length).toBeGreaterThan(0);
    expect(mutations.some((r) => r.actor_alias === 'alpha' && r.resource_type === 'task')).toBe(
      true
    );

    const denials = client.db.query("SELECT * FROM auth_audit WHERE outcome = 'deny'") as Array<{
      subject: string | null;
      detail: string | null;
    }>;
    expect(denials.length).toBeGreaterThan(0);
    // The unmapped stranger's denial carries their subject for provenance.
    expect(denials.some((r) => r.subject === 'stranger-sub')).toBe(true);
    // The policy denial is recorded too.
    expect(denials.some((r) => (r.detail ?? '').includes('access_denied') || r.subject === 'agent-sub')).toBe(
      true
    );
  });
});

describe('legacy-local default is unchanged', () => {
  it('reports unauthenticated legacy identity on /api/v1/me', async () => {
    const res = await fetch(`${LEGACY}/api/v1/me`);
    expect(res.status).toBe(200);
    const me = (await res.json()) as MeResponse;
    expect(me).toEqual({ authenticated: false, mode: 'legacy-local' });
  });

  it('still accepts unauthenticated task creation with caller-supplied actor', async () => {
    const res = await fetch(`${LEGACY}/api/v1/tasks`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ title: 'legacy task', created_by: 'bob' }),
    });
    expect(res.status).toBe(201);
    const task = (await res.json()) as { created_by: string };
    expect(task.created_by).toBe('bob');
  });

  it('does not require a token for REST reads', async () => {
    const res = await fetch(`${LEGACY}/api/v1/tasks`);
    expect(res.status).toBe(200);
  });
});

describe('SSE session identity binding', () => {
  it('rejects a session used by a different verified identity', async () => {
    const controller = new AbortController();
    try {
      // Legacy SSE protocol: the session id is delivered in the `endpoint`
      // event payload (POST target /mcp?sessionId=...), not a header.
      const sseRes = await fetch(`${SSE}/mcp`, {
        headers: { accept: 'text/event-stream', authorization: `Bearer ${workerToken}` },
        signal: controller.signal,
      });
      expect(sseRes.status).toBe(200);

      const reader = sseRes.body!.getReader();
      const { value } = await reader.read();
      const firstChunk = new TextDecoder().decode(value);
      const match = firstChunk.match(/sessionId=([A-Za-z0-9_-]+)/);
      const sessionId = match?.[1];
      expect(sessionId).toBeTruthy();

      // Same session, different identity → 403 identity mismatch.
      const impostor = await fetch(`${SSE}/mcp?sessionId=${sessionId}`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          authorization: `Bearer ${workerToken2}`,
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'ping' }),
      });
      expect(impostor.status).toBe(403);
      const body = (await impostor.json()) as { error: string };
      expect(body.error).toContain('identity mismatch');

      // Same session, same identity → past the auth boundary (not 403/401).
      const legitimate = await fetch(`${SSE}/mcp?sessionId=${sessionId}`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          authorization: `Bearer ${workerToken}`,
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'ping' }),
      });
      expect(legitimate.status).not.toBe(401);
      expect(legitimate.status).not.toBe(403);
    } finally {
      controller.abort();
    }
  });
});
