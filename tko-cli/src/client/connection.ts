import { TKOClient } from './mcp-client.js';
import type { Config } from '../config/schema.js';
import { TokenProvider } from '../auth/token-provider.js';
import { openSecretStoreForRead } from '../auth/store-factory.js';
import type { AuthHeaderProvider } from '../auth/types.js';

let clientInstance: TKOClient | null = null;

/**
 * Builds the auth header provider for the active profile. Cheap and never
 * throws: the secret store is opened lazily (first HTTP request), so a
 * missing backend simply means "no stored credentials" and legacy
 * unauthenticated usage keeps working.
 */
export function createAuthProvider(config?: Config): AuthHeaderProvider {
  return new TokenProvider({
    profile: config?.activeProfile ?? 'default',
    store: openSecretStoreForRead(),
  });
}

export function getClient(url: string, auth?: AuthHeaderProvider): TKOClient {
  if (!clientInstance) {
    clientInstance = new TKOClient(url, auth ? { auth } : undefined);
  }
  return clientInstance;
}

export async function ensureConnected(url: string, config?: Config): Promise<TKOClient> {
  const client = getClient(url, createAuthProvider(config));
  await client.connect();
  return client;
}

export async function disconnect(): Promise<void> {
  if (clientInstance) {
    await clientInstance.disconnect();
    clientInstance = null;
  }
}
