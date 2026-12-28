import { discoverIssuer } from './discovery.js';
import { AuthError } from './errors.js';
import { refreshAccessToken } from './oauth.js';
import type { SecretStore } from './store.js';
import { normalizeOrigin } from './types.js';
import type { AuthHeaderProvider, FetchLike, StoredCredentials, TokenSet } from './types.js';

/** Refresh this many ms before expiry (~60s before expiry per plan Phase 3). */
export const TOKEN_REFRESH_LEEWAY_MS = 60_000;

export function isExpiringSoon(credentials: StoredCredentials, nowMs: number): boolean {
  if (!credentials.expiresAt || credentials.expiresAt <= 0) return false;
  return nowMs >= credentials.expiresAt - TOKEN_REFRESH_LEEWAY_MS;
}

export interface TokenProviderOptions {
  profile: string;
  /** Secret store; null means no backend (unauthenticated unless TKO_ACCESS_TOKEN is set). */
  store: SecretStore | null;
  fetchImpl?: FetchLike;
  now?: () => number;
  /** Overrides process.env.TKO_ACCESS_TOKEN (tests). Empty string counts as unset. */
  envAccessToken?: string;
}

/**
 * Resolves a currently-valid access token for a profile.
 *
 * Precedence: TKO_ACCESS_TOKEN environment variable (explicit automation
 * token — used as-is, never refreshed, never persisted) > profile credential
 * from the native secret store (refreshed ~60s before expiry, single-flight).
 * Refresh failure is a hard error: never falls back to unauthenticated calls.
 */
export class TokenProvider implements AuthHeaderProvider {
  private credentials: StoredCredentials | null | undefined;
  private refreshInFlight: Promise<StoredCredentials> | null = null;
  private readonly fetchImpl: FetchLike;
  private readonly now: () => number;

  constructor(private readonly options: TokenProviderOptions) {
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.now = options.now ?? Date.now;
  }

  /** True when an explicit automation token is provided via the environment. */
  usesEnvToken(): boolean {
    return this.resolveEnvToken() !== undefined;
  }

  private resolveEnvToken(): string | undefined {
    const injected = this.options.envAccessToken;
    const token = injected !== undefined ? injected : process.env.TKO_ACCESS_TOKEN;
    return token ? token : undefined;
  }

  /** Loads (once) the credentials stored for the profile. */
  async getStoredCredentials(): Promise<StoredCredentials | null> {
    return this.loadCredentials();
  }

  async getAuthorizationHeaders(target: URL): Promise<Record<string, string> | null> {
    const envToken = this.resolveEnvToken();
    if (envToken) {
      return { authorization: `Bearer ${envToken}` };
    }
    const credentials = await this.loadCredentials();
    if (!credentials) return null;
    this.assertOriginBinding(credentials, target);
    await this.ensureUsable(credentials);
    const fresh = this.credentials as StoredCredentials;
    return { authorization: `Bearer ${fresh.accessToken}` };
  }

  async refreshAfter401(target: URL): Promise<boolean> {
    if (this.resolveEnvToken()) return false;
    const credentials = await this.loadCredentials();
    if (!credentials || !credentials.refreshToken) return false;
    this.assertOriginBinding(credentials, target);
    try {
      await this.startRefresh(credentials);
      return true;
    } catch {
      return false;
    }
  }

  private async loadCredentials(): Promise<StoredCredentials | null> {
    if (this.credentials !== undefined) return this.credentials;
    if (!this.options.store) {
      this.credentials = null;
      return null;
    }
    try {
      this.credentials = await this.options.store.load(this.options.profile);
    } catch {
      // An unreadable store must not break legacy unauthenticated usage; a
      // 401 from the server will surface the standard remediation instead.
      this.credentials = null;
    }
    return this.credentials;
  }

  private assertOriginBinding(credentials: StoredCredentials, target: URL): void {
    const bound = credentials.origin ? normalizeOrigin(credentials.origin) : '';
    if (!bound) return; // legacy records without a bound origin
    const targetOrigin = normalizeOrigin(target);
    if (bound === targetOrigin) return;
    throw new AuthError(
      'origin-mismatch',
      `Stored credentials for profile '${this.options.profile}' are bound to ${bound}, but this ` +
        `request targets ${targetOrigin}. Tokens are never sent to a different origin — ` +
        're-run `tko auth login` for this server, or set TKO_ACCESS_TOKEN explicitly.'
    );
  }

  private async ensureUsable(credentials: StoredCredentials): Promise<void> {
    if (!isExpiringSoon(credentials, this.now())) return;
    if (!credentials.refreshToken) {
      throw new AuthError(
        'refresh-failed',
        `The access token for profile '${this.options.profile}' has expired and there is no ` +
          'refresh token. Run `tko auth login`.'
      );
    }
    await this.startRefresh(credentials);
  }

  /** Single-flight refresh: concurrent callers share one in-flight request. */
  private startRefresh(credentials: StoredCredentials): Promise<StoredCredentials> {
    if (!this.refreshInFlight) {
      this.refreshInFlight = this.doRefresh(credentials).finally(() => {
        this.refreshInFlight = null;
      });
    }
    return this.refreshInFlight;
  }

  private async doRefresh(credentials: StoredCredentials): Promise<StoredCredentials> {
    const refreshToken = credentials.refreshToken;
    if (!refreshToken) {
      throw new AuthError(
        'refresh-failed',
        `No refresh token stored for profile '${this.options.profile}' — run \`tko auth login\`.`
      );
    }
    const failure = (error: unknown): AuthError =>
      new AuthError(
        'refresh-failed',
        `Token refresh failed for profile '${this.options.profile}': ${
          error instanceof Error ? error.message : String(error)
        } — run \`tko auth login\`.`
      );

    let metadata;
    try {
      metadata = await discoverIssuer(credentials.issuer, this.fetchImpl);
    } catch (error) {
      throw failure(error);
    }
    let refreshed: TokenSet;
    try {
      refreshed = await refreshAccessToken(
        {
          tokenEndpoint: metadata.token_endpoint,
          clientId: credentials.clientId,
          refreshToken,
        },
        this.fetchImpl
      );
    } catch (error) {
      throw failure(error);
    }

    const updated: StoredCredentials = {
      ...credentials,
      accessToken: refreshed.accessToken,
      refreshToken: refreshed.refreshToken ?? credentials.refreshToken,
      idToken: refreshed.idToken ?? credentials.idToken,
      scope: refreshed.scope ?? credentials.scope,
      expiresAt: refreshed.expiresIn ? this.now() + refreshed.expiresIn * 1000 : 0,
    };
    this.credentials = updated;
    if (this.options.store) {
      try {
        await this.options.store.save(this.options.profile, updated);
      } catch (error) {
        throw new AuthError(
          'refresh-failed',
          `Refreshed credentials for profile '${this.options.profile}' could not be persisted ` +
            `(${error instanceof Error ? error.message : String(error)}) — run \`tko auth login\`.`
        );
      }
    }
    return updated;
  }
}
