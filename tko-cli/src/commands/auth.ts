import { Command } from 'commander';
import chalk from 'chalk';
import { loadConfig, saveConfig } from '../config/loader.js';
import type { Config, Profile } from '../config/schema.js';
import { AuthError } from '../auth/errors.js';
import { loginWithBrowser, loginWithDevice } from '../auth/login.js';
import { openSecretStoreForRead, openSecretStoreForWrite } from '../auth/store-factory.js';
import { resolveAuthSettings, type ResolvedAuthSettings } from '../auth/settings.js';
import type { SecretStore } from '../auth/store.js';
import { TokenProvider } from '../auth/token-provider.js';
import { normalizeOrigin, type StoredCredentials } from '../auth/types.js';
import { verifyAgainstServer } from '../auth/verify.js';
import { exitWithError } from '../utils/errors.js';

const DEFAULT_PROFILE = 'default';

interface AuthCommandOptions {
  profile?: string;
}

interface LoginOptions extends AuthCommandOptions {
  issuer?: string;
  clientId?: string;
  device?: boolean;
  scopes?: string;
  memoryOnly?: boolean;
}

function formatRemaining(ms: number): string {
  const seconds = Math.max(0, Math.round(ms / 1000));
  const minutes = Math.floor(seconds / 60);
  const hours = Math.floor(minutes / 60);
  if (hours > 0) return `${hours}h ${minutes % 60}m`;
  if (minutes > 0) return `${minutes}m ${seconds % 60}s`;
  return `${seconds}s`;
}

/**
 * Loads the effective config for an auth command, tolerating a --profile that
 * does not exist yet (login can create it).
 */
async function loadAuthConfig(profile?: string, url?: string): Promise<Config> {
  try {
    return await loadConfig({ profile, url });
  } catch (error) {
    if (error instanceof Error && error.message.includes('not found in configuration')) {
      return await loadConfig({ url });
    }
    throw error;
  }
}

function resolveProfileName(options: AuthCommandOptions, config?: Config): string {
  return options.profile ?? config?.activeProfile ?? DEFAULT_PROFILE;
}

async function persistProfileAuth(
  profileName: string,
  serverUrl: string,
  settings: ResolvedAuthSettings
): Promise<void> {
  const current = await loadConfig({});
  const profiles = current.profiles ?? {};
  const existing: Profile | undefined = profiles[profileName];
  profiles[profileName] = {
    ...existing,
    url: existing?.url ?? serverUrl,
    issuer: settings.issuer,
    clientId: settings.clientId,
    ...(settings.audience ? { audience: settings.audience } : {}),
    ...(settings.scope ? { scope: settings.scope } : {}),
  };
  current.profiles = profiles;
  await saveConfig(current);
}

async function runLogin(options: LoginOptions, serverUrlOverride?: string): Promise<void> {
  const config = await loadAuthConfig(options.profile, serverUrlOverride);
  const profileName = resolveProfileName(options, config);
  if (!config.url) {
    throw new AuthError(
      'login-failed',
      'No server URL configured. Use --url or configure a profile before `tko auth login` ' +
        '(the stored credentials are bound to the server origin).'
    );
  }
  const settings = resolveAuthSettings(config, {
    issuer: options.issuer,
    clientId: options.clientId,
    scopes: options.scopes,
  });
  if (!settings.issuer) {
    throw new AuthError(
      'login-failed',
      'No OIDC issuer configured. Pass --issuer <url>, set TKO_OIDC_ISSUER, or set `issuer` ' +
        'on the profile in your tko config.'
    );
  }
  const origin = normalizeOrigin(config.url);
  const store: SecretStore = await openSecretStoreForWrite({ memoryOnly: options.memoryOnly });

  console.log(
    chalk.cyan(
      `Logging in to ${settings.issuer} (client '${settings.clientId}') for ${origin} ` +
        `as profile '${profileName}'...`
    )
  );

  const tokens = options.device
    ? await loginWithDevice({
        issuerUrl: settings.issuer,
        clientId: settings.clientId,
        scopes: settings.scope,
        audience: settings.audience,
        onDeviceAuthorization: (info) => {
          console.log(chalk.cyan('\nDevice authorization required:'));
          console.log(`  1. Open:  ${info.verificationUri}`);
          if (info.verificationUriComplete) {
            console.log(`     (direct link: ${info.verificationUriComplete})`);
          }
          console.log(`  2. Enter code: ${chalk.bold(info.userCode)}`);
          console.log(
            chalk.gray(
              `\nWaiting for authorization (code expires in ${Math.round(info.expiresInSeconds / 60)} min)...`
            )
          );
        },
      })
    : await loginWithBrowser({
        issuerUrl: settings.issuer,
        clientId: settings.clientId,
        scopes: settings.scope,
        audience: settings.audience,
        onAuthorizationUrl: (url) => {
          console.log(chalk.gray('\nOpening browser for sign-in:'));
          console.log(`  ${url}`);
          console.log(chalk.gray('(if no browser opens, paste the URL above manually)'));
        },
      });

  const credentials: StoredCredentials = {
    version: 1,
    profile: profileName,
    issuer: settings.issuer,
    clientId: settings.clientId,
    origin,
    accessToken: tokens.accessToken,
    refreshToken: tokens.refreshToken,
    idToken: tokens.idToken,
    scope: tokens.scope ?? settings.scope,
    expiresAt: tokens.expiresIn ? Date.now() + tokens.expiresIn * 1000 : 0,
    obtainedAt: Date.now(),
  };
  await store.save(profileName, credentials);

  try {
    await persistProfileAuth(profileName, config.url, settings);
  } catch (error) {
    console.warn(
      chalk.yellow(
        `Warning: logged in, but the profile auth settings could not be saved: ${
          error instanceof Error ? error.message : String(error)
        }`
      )
    );
  }

  const expiry = credentials.expiresAt
    ? ` Token expires ${new Date(credentials.expiresAt).toLocaleString()}.`
    : '';
  console.log(
    chalk.green(
      `✓ Logged in via ${credentials.issuer} for ${credentials.origin} (profile '${profileName}').${expiry}`
    )
  );
  console.log(chalk.gray('The token was stored in the native credential store; it is never printed.'));
  if (options.memoryOnly) {
    console.log(
      chalk.yellow(
        'Memory-only mode: credentials live in this process and are lost when the CLI exits.'
      )
    );
  }
}

async function runStatus(options: AuthCommandOptions, serverUrlOverride?: string): Promise<void> {
  let config: Config | undefined;
  try {
    config = await loadAuthConfig(options.profile, serverUrlOverride);
  } catch {
    config = undefined;
  }
  const profileName = resolveProfileName(options, config);
  const provider = new TokenProvider({
    profile: profileName,
    store: openSecretStoreForRead(),
  });

  if (provider.usesEnvToken()) {
    console.log(
      chalk.cyan(
        `Profile '${profileName}': using TKO_ACCESS_TOKEN from the environment ` +
          '(used as-is; not persisted, not refreshed).'
      )
    );
  } else {
    const credentials = await provider.getStoredCredentials();
    if (!credentials) {
      console.log(
        chalk.yellow(
          `Profile '${profileName}': no stored credentials. Run \`tko auth login\` to authenticate.`
        )
      );
      console.log(chalk.gray('Unauthenticated requests still work against legacy/local servers.'));
    } else {
      console.log(chalk.cyan(`Profile '${profileName}': stored credentials found`));
      console.log(`  Issuer:  ${credentials.issuer}`);
      console.log(`  Client:  ${credentials.clientId}`);
      console.log(`  Origin:  ${credentials.origin || '(not bound)'}`);
      if (credentials.scope) console.log(`  Scope:   ${credentials.scope}`);
      if (credentials.expiresAt > 0) {
        const remaining = credentials.expiresAt - Date.now();
        console.log(
          `  Expires: ${new Date(credentials.expiresAt).toLocaleString()} ` +
            `(${remaining > 0 ? `${formatRemaining(remaining)} remaining` : 'EXPIRED'})`
        );
      } else {
        console.log('  Expires: unknown (server did not report expires_in)');
      }
      console.log(`  Refresh token stored: ${credentials.refreshToken ? 'yes' : 'no'}`);
    }
  }

  if (!config?.url) return;
  const verification = await verifyAgainstServer(config.url, provider);
  if (verification.ok) {
    console.log(chalk.green(`✓ ${verification.summary}`));
  } else {
    throw new AuthError('unauthorized', verification.summary);
  }
}

async function runLogout(options: AuthCommandOptions, serverUrlOverride?: string): Promise<void> {
  let config: Config | undefined;
  try {
    config = await loadAuthConfig(options.profile, serverUrlOverride);
  } catch {
    config = undefined;
  }
  const profileName = resolveProfileName(options, config);
  const store = openSecretStoreForRead();
  if (!store) {
    console.log(
      `No secure credential backend on this platform (${process.platform}) — nothing to remove.`
    );
    return;
  }
  const existing = await store.load(profileName);
  if (!existing) {
    console.log(`Profile '${profileName}' has no stored credentials.`);
    return;
  }
  await store.remove(profileName);
  console.log(
    chalk.green(
      `✓ Cleared stored credentials for profile '${profileName}' (issuer ${existing.issuer}).`
    )
  );
  console.log(
    chalk.gray(
      'Note: this is a local logout only. Your identity provider (Keycloak) single sign-on ' +
        'browser session may still be active — opening the login page again may not prompt ' +
        'for credentials until that session ends.'
    )
  );
}

export function createAuthCommands(program: Command): void {
  const auth = program.command('auth').description('Manage TKO authentication (OIDC)');

  auth
    .command('login')
    .description(
      'Log in to a TKO server via OIDC (browser authorization code + PKCE by default, or device flow)'
    )
    .option('--profile <profile>', 'Profile to authenticate (defaults to active profile or "default")')
    .option('--issuer <url>', 'OIDC issuer URL (falls back to TKO_OIDC_ISSUER or the profile issuer)')
    .option(
      '--client-id <id>',
      'OAuth client id (falls back to TKO_OIDC_CLIENT_ID, the profile clientId, or "tko-cli")'
    )
    .option('--device', 'Use the device authorization flow (for headless environments)')
    .option(
      '--scopes <scopes>',
      'Scopes to request (comma- or space-separated; default "openid profile")'
    )
    .option(
      '--memory-only',
      'Keep tokens in process memory only (no secret-storage backend required; lost on exit)'
    )
    .action(async (options: LoginOptions, command) => {
      try {
        await runLogin(options, command.optsWithGlobals().url);
      } catch (error) {
        await exitWithError('Login failed:', error);
      }
    });

  auth
    .command('status')
    .description(
      'Show stored authentication state for a profile, optionally verified against the server'
    )
    .option('--profile <profile>', 'Profile to inspect')
    .action(async (options: AuthCommandOptions, command) => {
      try {
        await runStatus(options, command.optsWithGlobals().url);
      } catch (error) {
        await exitWithError('Auth status:', error);
      }
    });

  auth
    .command('logout')
    .description('Clear the stored credentials for a profile (local logout only)')
    .option('--profile <profile>', 'Profile to clear')
    .action(async (options: AuthCommandOptions, command) => {
      try {
        await runLogout(options, command.optsWithGlobals().url);
      } catch (error) {
        await exitWithError('Error:', error);
      }
    });
}
