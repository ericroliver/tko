/**
 * Authentication configuration
 *
 * Environment variables (TKO_* take precedence over TINYTASK_* aliases):
 *
 *   TKO_AUTH_MODE              'required' | 'legacy-local'  (default: legacy-local)
 *   TKO_OIDC_ISSUER            e.g. https://keycloak.example/realms/enigma-lab
 *   TKO_OIDC_AUDIENCE          resource audience expected in tokens (default: tko-api)
 *   TKO_OIDC_ALLOWED_CLIENTS   comma-separated azp allowlist (e.g. tko-cli,tko-shogun)
 *   TKO_PUBLIC_MCP_URL         canonical externally reachable TKO URL (RFC 9728 resource)
 *   TKO_AGENT_ALIASES          verified-principal -> task actor alias map. Either JSON
 *                              ({"<sub|azp:client>": "alias"}) or CSV (<key>=<alias>,...)
 *   TKO_OIDC_ALLOW_HTTP        'true' permits non-HTTPS issuers (dev only; loopback
 *                              issuers are always permitted)
 *   TKO_OIDC_JWKS_URI          optional pinned JWKS URI (must share the issuer origin)
 *
 * Fail-closed rule: TKO_AUTH_MODE=required without a usable issuer/audience is a
 * startup error — the server never silently downgrades to unauthenticated.
 */

import type { AuthMode } from './types.js';

/** Parsed, validated authentication configuration. */
export interface AuthConfig {
  mode: AuthMode;
  /** OIDC issuer URL (origin-pinned for discovery and JWKS). */
  issuer: string;
  /** Exact audience (`aud`) an access token must contain to be accepted. */
  audience: string;
  /**
   * Authorized-party (azp) allowlist. null means "not configured" — the azp
   * check is skipped and a warning is logged. An empty array is treated the
   * same as null.
   */
  allowedClients: string[] | null;
  /** Permitted JOSE algorithms (pinned — never extended by token headers). */
  algorithms: string[];
  /** Allowed clock skew for exp/nbf checks (seconds). */
  clockToleranceSec: number;
  /** How long OIDC discovery metadata is cached (ms). */
  jwksCacheMs: number;
  /** Optional explicit JWKS URI override (must share the issuer origin). */
  jwksUri?: string;
  /** Canonical externally reachable TKO base URL (for RFC 9728 metadata). */
  publicUrl?: string;
  /** Whether a non-HTTPS issuer is permitted (dev only). */
  allowHttpIssuer: boolean;
  /** Verified principal -> task actor alias map (TKO 2). */
  agentAliases: Record<string, string>;
}

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);

/** True when the URL points at this machine (loopback development issuer). */
export function isLoopbackUrl(rawUrl: string): boolean {
  try {
    return LOOPBACK_HOSTS.has(new URL(rawUrl).hostname);
  } catch {
    return false;
  }
}

function parseAliases(raw: string | undefined): Record<string, string> {
  if (!raw) return {};
  const trimmed = raw.trim();
  const map: Record<string, string> = {};
  const add = (key: string, alias: string) => {
    if (key && alias) map[key] = alias;
  };
  if (trimmed.startsWith('{')) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
          if (typeof value === 'string') add(key.trim(), value.trim());
        }
      }
    } catch {
      throw new Error('TKO_AGENT_ALIASES: invalid JSON map');
    }
  } else {
    for (const pair of trimmed.split(',')) {
      const idx = pair.indexOf('=');
      if (idx <= 0) {
        throw new Error(`TKO_AGENT_ALIASES: expected "<key>=<alias>" entries, got "${pair}"`);
      }
      add(pair.slice(0, idx).trim(), pair.slice(idx + 1).trim());
    }
  }
  return map;
}

/**
 * Load and validate auth configuration from the environment.
 * Throws when mode is 'required' but the configuration is unusable.
 */
export function loadAuthConfig(env: NodeJS.ProcessEnv = process.env): AuthConfig {
  const modeEnv = env.TKO_AUTH_MODE ?? env.TINYTASK_AUTH_MODE ?? 'legacy-local';
  if (modeEnv !== 'required' && modeEnv !== 'legacy-local') {
    throw new Error(`Invalid TKO_AUTH_MODE: "${modeEnv}". Must be 'required' or 'legacy-local'.`);
  }

  const issuer = (env.TKO_OIDC_ISSUER ?? env.TINYTASK_OIDC_ISSUER ?? '').trim();
  const audience = (env.TKO_OIDC_AUDIENCE ?? env.TINYTASK_OIDC_AUDIENCE ?? 'tko-api').trim();
  const allowHttpIssuer = (env.TKO_OIDC_ALLOW_HTTP ?? '') === 'true';
  const publicUrl = (env.TKO_PUBLIC_MCP_URL ?? '').trim() || undefined;
  const jwksUri = (env.TKO_OIDC_JWKS_URI ?? '').trim() || undefined;
  const agentAliases = parseAliases(env.TKO_AGENT_ALIASES);

  if (modeEnv === 'required') {
    if (!issuer) {
      throw new Error(
        "TKO_AUTH_MODE=required but TKO_OIDC_ISSUER is not set — refusing to start without an issuer (fail closed)."
      );
    }
    let parsed: URL;
    try {
      parsed = new URL(issuer);
    } catch {
      throw new Error(`TKO_OIDC_ISSUER is not a valid URL: "${issuer}"`);
    }
    if (parsed.protocol !== 'https:' && !isLoopbackUrl(issuer) && !allowHttpIssuer) {
      throw new Error(
        `TKO_OIDC_ISSUER must use HTTPS (got ${parsed.protocol}). ` +
          'Use a loopback URL or set TKO_OIDC_ALLOW_HTTP=true for development.'
      );
    }
  }

  const allowedClientsRaw = (env.TKO_OIDC_ALLOWED_CLIENTS ?? '').trim();
  const allowedClients = allowedClientsRaw
    ? allowedClientsRaw
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean)
    : null;

  return {
    mode: modeEnv,
    issuer,
    audience,
    allowedClients,
    algorithms: ['RS256'],
    clockToleranceSec: 60,
    jwksCacheMs: 5 * 60 * 1000,
    jwksUri,
    publicUrl,
    allowHttpIssuer,
    agentAliases,
  };
}
