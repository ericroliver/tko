import type { Config } from '../config/schema.js';

export interface ResolvedAuthSettings {
  /** OIDC issuer URL, without trailing slash. Undefined when not configured. */
  issuer?: string;
  clientId: string;
  audience?: string;
  scope?: string;
}

export const DEFAULT_TKO_CLIENT_ID = 'tko-cli';
export const DEFAULT_TKO_AUDIENCE = 'tko-api';
export const DEFAULT_LOGIN_SCOPES = 'openid profile';

export interface AuthSettingsOverrides {
  issuer?: string;
  clientId?: string;
  /** May be comma- or space-separated; normalized to space-separated. */
  scopes?: string;
  audience?: string;
}

/**
 * Resolves profile auth settings: CLI option > environment variable
 * (TKO_OIDC_ISSUER / TKO_OIDC_CLIENT_ID / TKO_OIDC_AUDIENCE — names match the
 * server) > profile config field > built-in default.
 */
export function resolveAuthSettings(
  config?: Pick<Config, 'issuer' | 'clientId' | 'audience' | 'scope'>,
  overrides: AuthSettingsOverrides = {}
): ResolvedAuthSettings {
  const env = {
    issuer: process.env.TKO_OIDC_ISSUER || undefined,
    clientId: process.env.TKO_OIDC_CLIENT_ID || undefined,
    audience: process.env.TKO_OIDC_AUDIENCE || undefined,
  };
  const issuer = overrides.issuer || env.issuer || config?.issuer || undefined;
  const clientId = overrides.clientId || env.clientId || config?.clientId || DEFAULT_TKO_CLIENT_ID;
  const audience = overrides.audience || env.audience || config?.audience || DEFAULT_TKO_AUDIENCE;
  const scope = (overrides.scopes || config?.scope || '')
    .replace(/,/g, ' ')
    .trim()
    .replace(/\s+/g, ' ');
  return {
    issuer: issuer ? issuer.replace(/\/+$/, '') : undefined,
    clientId,
    audience: audience || undefined,
    scope: scope || undefined,
  };
}
