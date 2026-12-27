import { AuthError } from './errors.js';
import type { AuthHeaderProvider, FetchLike } from './types.js';

export interface MeIdentity {
  kind?: string;
  subject?: string;
  issuer?: string;
  clientId?: string;
  username?: string;
  roles?: string[];
  alias?: string | null;
  expiresAt?: number;
}

export interface MeResponse {
  authenticated?: boolean;
  mode?: string;
  identity?: MeIdentity;
}

export interface MeVerification {
  ok: boolean;
  summary: string;
}

/**
 * Verifies the stored credential against the server contract
 * `GET {origin}/api/v1/me` (Bearer → 200 identity; 401 → rejected;
 * unauthenticated → 200 {"authenticated":false,"mode":"legacy-local"}).
 */
export async function verifyAgainstServer(
  serverUrl: string,
  provider: AuthHeaderProvider,
  fetchImpl: FetchLike = fetch
): Promise<MeVerification> {
  let meUrl: URL;
  try {
    meUrl = new URL('/api/v1/me', serverUrl);
  } catch {
    return { ok: false, summary: `Invalid server URL: ${serverUrl}` };
  }

  let headers: Record<string, string> | null;
  try {
    headers = await provider.getAuthorizationHeaders(meUrl);
  } catch (error) {
    return {
      ok: false,
      summary:
        error instanceof Error
          ? error.message
          : 'Could not resolve credentials for verification.',
    };
  }

  try {
    const response = await fetchImpl(meUrl, { method: 'GET', headers: headers ?? {} });
    const body = (await response.json().catch(() => null)) as MeResponse | null;
    if (response.ok && body && typeof body === 'object') {
      if (body.authenticated === true) {
        const identity = body.identity ?? {};
        const username = identity.username ?? 'unknown';
        const kind = identity.kind ?? 'unknown';
        const roles = Array.isArray(identity.roles) ? identity.roles.join(', ') : '';
        return {
          ok: true,
          summary: `Server accepted the credential (mode: ${body.mode ?? 'unknown'}): ` +
            `${kind} '${username}'${roles ? `, roles: ${roles}` : ''}`,
        };
      }
      return {
        ok: true,
        summary: `Server reports no authentication (mode: ${body.mode ?? 'unknown'})`,
      };
    }
    if (response.status === 401) {
      return {
        ok: false,
        summary: 'Server rejected the credential (HTTP 401) — run `tko auth login` or set TKO_ACCESS_TOKEN.',
      };
    }
    return { ok: false, summary: `Unexpected response from /api/v1/me (HTTP ${response.status})` };
  } catch (error) {
    return {
      ok: false,
      summary: `Could not reach ${meUrl.toString()}: ${
        error instanceof Error ? error.message : String(error)
      }`,
    };
  }
}

export class AuthVerificationError extends AuthError {
  constructor(summary: string) {
    super('unauthorized', summary);
    this.name = 'AuthVerificationError';
  }
}
