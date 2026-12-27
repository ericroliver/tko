import { AuthError } from './errors.js';
import type { FetchLike, IssuerMetadata } from './types.js';

/**
 * Per-process cache of issuer discovery documents. Discovery is performed at
 * most once per issuer per CLI invocation.
 */
const cache = new Map<string, IssuerMetadata>();

export function clearDiscoveryCache(): void {
  cache.clear();
}

function stripTrailingSlash(url: string): string {
  return url.replace(/\/+$/, '');
}

/** Discovery must never be attempted over plain HTTP to a non-loopback host. */
function validateDiscoveryOrigin(issuerUrl: string): URL {
  let url: URL;
  try {
    url = new URL(issuerUrl);
  } catch {
    throw new AuthError('discovery-failed', `Invalid OIDC issuer URL: '${issuerUrl}'.`);
  }
  const loopback =
    url.hostname === 'localhost' ||
    url.hostname === '127.0.0.1' ||
    url.hostname === '[::1]' ||
    url.hostname === '::1';
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback)) {
    throw new AuthError(
      'discovery-failed',
      `Refusing OIDC discovery over insecure transport for '${url.origin}'. Use an https:// issuer (or a loopback issuer for local development).`
    );
  }
  return url;
}

export async function discoverIssuer(
  issuerUrl: string,
  fetchImpl: FetchLike = fetch
): Promise<IssuerMetadata> {
  const base = validateDiscoveryOrigin(issuerUrl);
  const cacheKey = `${base.origin}${stripTrailingSlash(base.pathname)}`;
  const hit = cache.get(cacheKey);
  if (hit) return hit;

  const discoveryUrl = `${cacheKey}/.well-known/openid-configuration`;
  let response: Response;
  try {
    response = await fetchImpl(discoveryUrl, {
      method: 'GET',
      headers: { accept: 'application/json' },
    });
  } catch (error) {
    throw new AuthError(
      'discovery-failed',
      `Could not reach the OIDC discovery endpoint ${discoveryUrl}: ${
        error instanceof Error ? error.message : String(error)
      }`
    );
  }
  if (!response.ok) {
    throw new AuthError(
      'discovery-failed',
      `OIDC discovery at ${discoveryUrl} failed with HTTP ${response.status}.`
    );
  }
  const json: unknown = await response.json().catch(() => undefined);
  const metadata = parseIssuerMetadata(json, stripTrailingSlash(issuerUrl));
  cache.set(cacheKey, metadata);
  return metadata;
}

/**
 * Validates a discovery document against the requested issuer (OIDC
 * Discovery 4.3 requires the advertised `issuer` to match) and extracts the
 * endpoints the CLI needs.
 */
export function parseIssuerMetadata(json: unknown, requestedIssuer: string): IssuerMetadata {
  if (typeof json !== 'object' || json === null) {
    throw new AuthError('discovery-failed', 'OIDC discovery returned a non-JSON response.');
  }
  const raw = json as Record<string, unknown>;
  const issuer = typeof raw.issuer === 'string' ? raw.issuer : undefined;
  const tokenEndpoint = typeof raw.token_endpoint === 'string' ? raw.token_endpoint : undefined;
  if (!issuer || !tokenEndpoint) {
    throw new AuthError(
      'discovery-failed',
      'OIDC discovery response is missing required fields (issuer, token_endpoint).'
    );
  }
  if (stripTrailingSlash(issuer) !== stripTrailingSlash(requestedIssuer)) {
    throw new AuthError(
      'discovery-failed',
      `Issuer mismatch: discovery for '${requestedIssuer}' advertises issuer '${issuer}'. Check the configured issuer URL.`
    );
  }
  return {
    issuer,
    authorization_endpoint: optionalString(raw.authorization_endpoint),
    token_endpoint: tokenEndpoint,
    device_authorization_endpoint: optionalString(raw.device_authorization_endpoint),
    code_challenge_methods_supported: Array.isArray(raw.code_challenge_methods_supported)
      ? raw.code_challenge_methods_supported.filter(
          (value): value is string => typeof value === 'string'
        )
      : undefined,
  };
}

function optionalString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}
