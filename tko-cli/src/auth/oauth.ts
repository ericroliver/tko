import { AuthError, type AuthErrorCode } from './errors.js';
import type { DeviceAuthorizationResponse, FetchLike, TokenSet } from './types.js';

const DEVICE_GRANT = 'urn:ietf:params:oauth:grant-type:device_code';
/** RFC 8628 §3.5: a slow_down response increases the polling interval by 5s. */
export const DEVICE_SLOW_DOWN_PENALTY_MS = 5_000;
/** RFC 8628 default when the server does not advertise an interval. */
const DEFAULT_DEVICE_INTERVAL_MS = 5_000;
const DEFAULT_DEVICE_EXPIRES_S = 600;

function formBody(params: Record<string, string | undefined>): string {
  const body = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== '') body.set(key, value);
  }
  return body.toString();
}

async function postForm(
  endpoint: string,
  body: string,
  fetchImpl: FetchLike,
  context: string
): Promise<unknown> {
  let response: Response;
  try {
    response = await fetchImpl(endpoint, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
      body,
    });
  } catch (error) {
    throw new AuthError(
      'login-failed',
      `${context}: could not reach ${endpoint} — ${
        error instanceof Error ? error.message : String(error)
      }`
    );
  }
  const text = await response.text().catch(() => '');
  if (!text) {
    throw new AuthError(
      'login-failed',
      `${context}: ${endpoint} returned HTTP ${response.status} with an empty body.`
    );
  }
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new AuthError(
      'login-failed',
      `${context}: ${endpoint} returned a non-JSON response (HTTP ${response.status}).`
    );
  }
}

/**
 * Validates an OAuth token response into a TokenSet. OAuth error bodies
 * ({error, error_description}) are turned into AuthError.
 */
export function parseTokenResponse(
  json: unknown,
  context: string,
  errorCode: AuthErrorCode = 'login-failed'
): TokenSet {
  if (typeof json !== 'object' || json === null) {
    throw new AuthError(errorCode, `${context}: token endpoint returned a non-JSON response.`);
  }
  const raw = json as Record<string, unknown>;
  const error = typeof raw.error === 'string' ? raw.error : undefined;
  if (error) {
    const description = typeof raw.error_description === 'string' ? raw.error_description : '';
    throw new AuthError(
      errorCode,
      `${context}: token request failed (${error})${description ? `: ${description}` : ''}`
    );
  }
  const accessToken = typeof raw.access_token === 'string' ? raw.access_token : undefined;
  if (!accessToken) {
    throw new AuthError(errorCode, `${context}: token response contained no access_token.`);
  }
  return {
    accessToken,
    refreshToken: typeof raw.refresh_token === 'string' ? raw.refresh_token : undefined,
    idToken: typeof raw.id_token === 'string' ? raw.id_token : undefined,
    scope: typeof raw.scope === 'string' ? raw.scope : undefined,
    expiresIn: typeof raw.expires_in === 'number' ? raw.expires_in : undefined,
  };
}

export interface ExchangeAuthorizationCodeParams {
  tokenEndpoint: string;
  clientId: string;
  code: string;
  redirectUri: string;
  codeVerifier: string;
  audience?: string;
}

/** RFC 6749 §4.1.3 with PKCE (RFC 7636). Public client: no client secret. */
export async function exchangeAuthorizationCode(
  params: ExchangeAuthorizationCodeParams,
  fetchImpl: FetchLike
): Promise<TokenSet> {
  const json = await postForm(
    params.tokenEndpoint,
    formBody({
      grant_type: 'authorization_code',
      client_id: params.clientId,
      code: params.code,
      redirect_uri: params.redirectUri,
      code_verifier: params.codeVerifier,
      audience: params.audience,
    }),
    fetchImpl,
    'Authorization code exchange'
  );
  return parseTokenResponse(json, 'Authorization code exchange');
}

export interface RefreshParams {
  tokenEndpoint: string;
  clientId: string;
  refreshToken: string;
}

export async function refreshAccessToken(
  params: RefreshParams,
  fetchImpl: FetchLike
): Promise<TokenSet> {
  const json = await postForm(
    params.tokenEndpoint,
    formBody({
      grant_type: 'refresh_token',
      client_id: params.clientId,
      refresh_token: params.refreshToken,
    }),
    fetchImpl,
    'Token refresh'
  );
  return parseTokenResponse(json, 'Token refresh', 'refresh-failed');
}

export interface DeviceAuthorizationParams {
  clientId: string;
  scopes?: string;
  audience?: string;
}

/** RFC 8628 §3.1: request device code + user code from the IdP. */
export async function requestDeviceAuthorization(
  deviceEndpoint: string,
  params: DeviceAuthorizationParams,
  fetchImpl: FetchLike
): Promise<DeviceAuthorizationResponse> {
  const json = await postForm(
    deviceEndpoint,
    formBody({ client_id: params.clientId, scope: params.scopes, audience: params.audience }),
    fetchImpl,
    'Device authorization'
  );
  return parseDeviceAuthorization(json);
}

export function parseDeviceAuthorization(json: unknown): DeviceAuthorizationResponse {
  if (typeof json !== 'object' || json === null) {
    throw new AuthError('login-failed', 'Device authorization endpoint returned a non-JSON response.');
  }
  const raw = json as Record<string, unknown>;
  const deviceCode = typeof raw.device_code === 'string' ? raw.device_code : undefined;
  const userCode = typeof raw.user_code === 'string' ? raw.user_code : undefined;
  const verificationUri = typeof raw.verification_uri === 'string' ? raw.verification_uri : undefined;
  if (!deviceCode || !userCode || !verificationUri) {
    throw new AuthError(
      'login-failed',
      'Device authorization response is missing device_code, user_code or verification_uri.'
    );
  }
  return {
    deviceCode,
    userCode,
    verificationUri,
    verificationUriComplete:
      typeof raw.verification_uri_complete === 'string' ? raw.verification_uri_complete : undefined,
    intervalSeconds:
      typeof raw.interval === 'number' && raw.interval > 0 ? raw.interval : 5,
    expiresInSeconds:
      typeof raw.expires_in === 'number' && raw.expires_in > 0 ? raw.expires_in : DEFAULT_DEVICE_EXPIRES_S,
  };
}

export type DevicePollStatus = 'pending' | 'slow_down' | 'denied' | 'expired';

export type DevicePollStep =
  | { status: 'pending'; slowDown: boolean }
  | { status: 'denied' }
  | { status: 'expired' }
  | { status: 'success'; tokens: TokenSet };

/**
 * Pure classifier for one token-endpoint poll response during the device
 * flow. Pending/slow_down keep polling (slow_down raises the interval);
 * access_denied and expired_token abort.
 */
export function classifyDevicePollResponse(json: unknown): DevicePollStep {
  if (typeof json === 'object' && json !== null && 'access_token' in json) {
    return { status: 'success', tokens: parseTokenResponse(json, 'Device flow poll') };
  }
  const error =
    typeof json === 'object' && json !== null && typeof (json as Record<string, unknown>).error === 'string'
      ? ((json as Record<string, unknown>).error as string)
      : undefined;
  if (error === 'authorization_pending') return { status: 'pending', slowDown: false };
  if (error === 'slow_down') return { status: 'pending', slowDown: true };
  if (error === 'access_denied') return { status: 'denied' };
  if (error === 'expired_token') return { status: 'expired' };
  throw new AuthError(
    'login-failed',
    `Device flow poll failed (${error ?? 'unexpected response'}) — run \`tko auth login\` again.`
  );
}

export interface DevicePollParams {
  tokenEndpoint: string;
  clientId: string;
  deviceCode: string;
  initialIntervalMs: number;
  /** Epoch ms after which the device code must be considered expired. */
  deadline: number;
  audience?: string;
}

export type SleepFn = (ms: number) => Promise<void>;

export const defaultSleep: SleepFn = (ms) =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

/** RFC 8628 §3.4/§3.5 polling loop with interval + slow_down handling. */
export async function pollDeviceToken(
  params: DevicePollParams,
  fetchImpl: FetchLike,
  sleep: SleepFn = defaultSleep,
  now: () => number = Date.now
): Promise<TokenSet> {
  let intervalMs = params.initialIntervalMs || DEFAULT_DEVICE_INTERVAL_MS;
  for (;;) {
    if (now() >= params.deadline) {
      throw new AuthError(
        'login-failed',
        'Device code expired before authorization completed — run `tko auth login` again.'
      );
    }
    await sleep(intervalMs);
    const json = await postForm(
      params.tokenEndpoint,
      formBody({
        grant_type: DEVICE_GRANT,
        device_code: params.deviceCode,
        client_id: params.clientId,
        audience: params.audience,
      }),
      fetchImpl,
      'Device flow poll'
    );
    const step = classifyDevicePollResponse(json);
    if (step.status === 'success') return step.tokens;
    if (step.status === 'pending') {
      if (step.slowDown) intervalMs += DEVICE_SLOW_DOWN_PENALTY_MS;
      continue;
    }
    if (step.status === 'denied') {
      throw new AuthError('login-failed', 'Device authorization was denied by the user.');
    }
    throw new AuthError(
      'login-failed',
      'Device code expired before authorization completed — run `tko auth login` again.'
    );
  }
}
