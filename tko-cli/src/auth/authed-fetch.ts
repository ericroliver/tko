import { AuthError } from './errors.js';
import { normalizeOrigin } from './types.js';
import type { AuthHeaderProvider, FetchLike } from './types.js';

/**
 * Wraps a base fetch so every request carries the Authorization header from
 * the provider, with careful refresh-on-401-once semantics:
 *  - requests sent WITHOUT a token (legacy/local servers) are returned as-is;
 *  - a 401 on a safe request (GET/DELETE, or the JSON-RPC `initialize` POST)
 *    triggers a single-flight credential refresh and one retry;
 *  - a 401 on any other request (non-idempotent mutations) is never retried —
 *    it surfaces as a clear AuthError with remediation instead.
 */
export function createAuthedFetch(provider: AuthHeaderProvider, baseFetch: FetchLike): FetchLike {
  return async (url, init) => {
    const target = new URL(typeof url === 'string' ? url : url.toString());
    const headers = await provider.getAuthorizationHeaders(target);
    const send = (authHeaders: Record<string, string> | null): Promise<Response> =>
      baseFetch(url, mergeRequestInit(init, authHeaders));

    let response = await send(headers);
    if (response.status !== 401 || !headers) return response;

    if (!canSafelyRetry(init)) {
      throw unauthorizedError(target);
    }
    const refreshed = await provider.refreshAfter401(target);
    if (!refreshed) throw unauthorizedError(target);
    const retryHeaders = await provider.getAuthorizationHeaders(target);
    response = await send(retryHeaders);
    if (response.status === 401) throw unauthorizedError(target);
    return response;
  };
}

function unauthorizedError(target: URL): AuthError {
  return new AuthError(
    'unauthorized',
    `TKO server at ${normalizeOrigin(target)} rejected the request (HTTP 401). ` +
      'Run `tko auth login` to refresh your credentials, or set TKO_ACCESS_TOKEN for explicit automation access.'
  );
}

/**
 * A 401 may only be retried when replaying the request cannot cause a
 * duplicate mutation: GET/DELETE/HEAD, or the JSON-RPC `initialize` request
 * that opens an MCP session. Anything else (tool calls, notifications) is
 * treated as non-idempotent and is not replayed.
 */
export function canSafelyRetry(init: RequestInit | undefined): boolean {
  const method = (init?.method ?? 'GET').toUpperCase();
  if (method === 'GET' || method === 'DELETE' || method === 'HEAD') return true;
  if (method !== 'POST') return false;
  const body = init?.body;
  if (typeof body !== 'string') return false;
  try {
    const parsed: unknown = JSON.parse(body);
    if (parsed && typeof parsed === 'object' && 'method' in parsed) {
      return (parsed as { method?: unknown }).method === 'initialize';
    }
  } catch {
    // Not JSON — treat as unsafe.
  }
  return false;
}

function mergeRequestInit(
  init: RequestInit | undefined,
  authHeaders: Record<string, string> | null
): RequestInit {
  if (!authHeaders) return init ?? {};
  const headers = new Headers(init?.headers ?? {});
  for (const [name, value] of Object.entries(authHeaders)) {
    headers.set(name, value);
  }
  return { ...(init ?? {}), headers };
}
