import { openBrowser } from './browser.js';
import { discoverIssuer } from './discovery.js';
import { AuthError } from './errors.js';
import {
  classifyDevicePollResponse,
  exchangeAuthorizationCode,
  pollDeviceToken,
  requestDeviceAuthorization,
  type SleepFn,
} from './oauth.js';
import { codeChallengeS256, generateCodeVerifier, generateNonce, generateState } from './pkce.js';
import { waitForLoopbackCallback, type LoopbackWaiter } from './loopback.js';
import type { DeviceAuthorizationResponse, FetchLike, TokenSet } from './types.js';

export interface PkceBundle {
  verifier: string;
  challenge: string;
  state: string;
  nonce: string;
}

export function createPkceBundle(): PkceBundle {
  return {
    verifier: generateCodeVerifier(),
    challenge: '',
    state: generateState(),
    nonce: generateNonce(),
  };
}

export interface LoginFlowOptions {
  issuerUrl: string;
  clientId: string;
  scopes?: string;
  audience?: string;
  fetchImpl?: FetchLike;
  /** Notified with the authorization URL before the browser is opened. */
  onAuthorizationUrl?: (url: string) => void;
  openBrowser?: (url: string) => void;
  /** Injectable for tests (defaults to a real 127.0.0.1 listener). */
  loopbackWaiter?: () => Promise<LoopbackWaiter>;
  /** Injectable PKCE bundle for tests. */
  pkce?: PkceBundle;
  /** Device flow: notified with the user code / verification URI. */
  onDeviceAuthorization?: (info: DeviceAuthorizationResponse) => void;
  sleep?: SleepFn;
  now?: () => number;
}

export function buildAuthorizationUrl(params: {
  authorizationEndpoint: string;
  clientId: string;
  redirectUri: string;
  scopes?: string;
  audience?: string;
  codeChallenge: string;
  state: string;
  nonce: string;
}): string {
  const url = new URL(params.authorizationEndpoint);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('client_id', params.clientId);
  url.searchParams.set('redirect_uri', params.redirectUri);
  if (params.scopes) url.searchParams.set('scope', params.scopes);
  if (params.audience) url.searchParams.set('audience', params.audience);
  url.searchParams.set('code_challenge', params.codeChallenge);
  url.searchParams.set('code_challenge_method', 'S256');
  url.searchParams.set('state', params.state);
  url.searchParams.set('nonce', params.nonce);
  return url.toString();
}

/**
 * Browser sign-in: authorization code flow with PKCE (S256), state and nonce,
 * against a 127.0.0.1 loopback redirect. No credentials are ever prompted for
 * inside TKO — the identity provider owns the browser session.
 */
export async function loginWithBrowser(options: LoginFlowOptions): Promise<TokenSet> {
  const metadata = await discoverIssuer(options.issuerUrl, options.fetchImpl);
  if (!metadata.authorization_endpoint) {
    throw new AuthError(
      'discovery-failed',
      `Issuer ${metadata.issuer} does not advertise an authorization endpoint; ` +
        'the browser flow is unavailable. Try `tko auth login --device`.'
    );
  }

  const pkce: PkceBundle =
    options.pkce ?? { ...createPkceBundle(), challenge: '' };
  const bundle: PkceBundle = {
    verifier: pkce.verifier,
    challenge: pkce.challenge || codeChallengeS256(pkce.verifier),
    state: pkce.state,
    nonce: pkce.nonce,
  };

  const waiter = options.loopbackWaiter ?? waitForLoopbackCallback;
  const { port, callback, close } = await waiter();
  try {
    const redirectUri = `http://127.0.0.1:${port}/callback`;
    const authUrl = buildAuthorizationUrl({
      authorizationEndpoint: metadata.authorization_endpoint,
      clientId: options.clientId,
      redirectUri,
      scopes: options.scopes,
      audience: options.audience,
      codeChallenge: bundle.challenge,
      state: bundle.state,
      nonce: bundle.nonce,
    });
    options.onAuthorizationUrl?.(authUrl);
    (options.openBrowser ?? openBrowser)(authUrl);

    const result = await callback;
    if (result.error) {
      throw new AuthError(
        'login-failed',
        `Authorization failed: ${result.error}${result.errorDescription ? ` — ${result.errorDescription}` : ''}`
      );
    }
    if (result.state !== bundle.state) {
      throw new AuthError(
        'login-failed',
        'State parameter mismatch on the login redirect — the request may have been tampered with. Run `tko auth login` again.'
      );
    }
    if (!result.code) {
      throw new AuthError(
        'login-failed',
        'The authorization redirect did not include an authorization code. Run `tko auth login` again.'
      );
    }
    return await exchangeAuthorizationCode(
      {
        tokenEndpoint: metadata.token_endpoint,
        clientId: options.clientId,
        code: result.code,
        redirectUri,
        codeVerifier: bundle.verifier,
        audience: options.audience,
      },
      options.fetchImpl ?? fetch
    );
  } finally {
    await close();
  }
}

export interface DeviceLoginOptions extends LoginFlowOptions {
  onDeviceAuthorization: (info: DeviceAuthorizationResponse) => void;
}

/**
 * Headless sign-in via the OAuth device authorization grant (RFC 8628).
 * Prints the verification URI + user code and polls the token endpoint,
 * honoring `interval`, `slow_down`, `authorization_pending`, `expired_token`
 * and `access_denied`.
 */
export async function loginWithDevice(options: DeviceLoginOptions): Promise<TokenSet> {
  const metadata = await discoverIssuer(options.issuerUrl, options.fetchImpl);
  if (!metadata.device_authorization_endpoint) {
    throw new AuthError(
      'discovery-failed',
      `Issuer ${metadata.issuer} does not support the device authorization grant ` +
        '(no device_authorization_endpoint in discovery metadata).'
    );
  }
  const authorization = await requestDeviceAuthorization(
    metadata.device_authorization_endpoint,
    { clientId: options.clientId, scopes: options.scopes, audience: options.audience },
    options.fetchImpl ?? fetch
  );
  options.onDeviceAuthorization(authorization);
  return await pollDeviceToken(
    {
      tokenEndpoint: metadata.token_endpoint,
      clientId: options.clientId,
      deviceCode: authorization.deviceCode,
      initialIntervalMs: authorization.intervalSeconds * 1000,
      deadline: (options.now ?? Date.now)() + authorization.expiresInSeconds * 1000,
      audience: options.audience,
    },
    options.fetchImpl ?? fetch,
    options.sleep,
    options.now
  );
}

export { classifyDevicePollResponse };
