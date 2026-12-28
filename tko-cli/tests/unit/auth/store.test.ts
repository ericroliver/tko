import { describe, it, expect } from 'vitest';
import {
  MemorySecretStore,
  parseStoredCredentials,
  serializeCredentials,
} from '../../../src/auth/store.js';
import { backendForPlatform, openSecretStoreForWrite } from '../../../src/auth/store-factory.js';
import { KeychainSecretStore } from '../../../src/auth/store-keychain.js';
import { SecretServiceStore } from '../../../src/auth/store-secret-service.js';
import { WindowsCredentialStore } from '../../../src/auth/store-wincred.js';
import { AuthError } from '../../../src/auth/errors.js';
import { makeCredentials } from './helpers.js';
import { ExecCall } from './exec-recorder.js';

describe('store abstraction', () => {
  it('round-trips credentials through the memory store', async () => {
    const store = new MemorySecretStore();
    const credentials = makeCredentials({ profile: 'work' });
    await store.save('work', credentials);
    expect(await store.load('work')).toEqual(credentials);
    await store.remove('work');
    expect(await store.load('work')).toBeNull();
  });

  it('serializes and validates stored blobs', () => {
    const credentials = makeCredentials();
    expect(parseStoredCredentials(serializeCredentials(credentials))).toEqual(credentials);
    expect(parseStoredCredentials('not json')).toBeNull();
    expect(parseStoredCredentials(JSON.stringify({ refreshToken: 'x' }))).toBeNull();
    expect(parseStoredCredentials(JSON.stringify({ accessToken: 'at' }))).toMatchObject({
      accessToken: 'at',
      expiresAt: 0,
      origin: '',
    });
  });

  it('picks a native backend per platform', () => {
    expect(backendForPlatform('darwin')?.name).toBe('macos-keychain');
    expect(backendForPlatform('linux')?.name).toBe('secret-service');
    expect(backendForPlatform('win32')?.name).toBe('windows-credential-manager');
    expect(backendForPlatform('sunos')).toBeNull();
  });

  it('refuses to write credentials without a secure backend unless --memory-only', async () => {
    await expect(openSecretStoreForWrite({ platform: 'sunos' })).rejects.toThrow(
      /--memory-only/
    );
    const memory = await openSecretStoreForWrite({ memoryOnly: true, platform: 'sunos' });
    expect(memory.name).toBe('memory');
  });
});

describe('macOS Keychain backend (injected exec, no real keychain)', () => {
  it('stores via add-generic-password with update flag and loads via find', async () => {
    const exec = new ExecCall();
    const store = new KeychainSecretStore(exec.run);
    const credentials = makeCredentials({ profile: 'prod' });
    await store.save('prod', credentials);
    expect(exec.calls[0].file).toBe('security');
    expect(exec.calls[0].args).toContain('-U');
    expect(exec.calls[0].args).toContain('tko-cli');
    expect(exec.calls[0].args).toContain('prod');
    expect(exec.calls[0].args.at(-1)).toBe(serializeCredentials(credentials));

    exec.respond(serializeCredentials(credentials));
    expect(await store.load('prod')).toEqual(credentials);
    expect(exec.calls.at(-1)?.args).toEqual([
      'find-generic-password',
      '-s',
      'tko-cli',
      '-a',
      'prod',
      '-w',
    ]);
  });

  it('treats missing item (exit 44) delete and failed lookups gracefully', async () => {
    const exec = new ExecCall();
    const store = new KeychainSecretStore(exec.run);
    exec.respond('', 1);
    expect(await store.load('prod')).toBeNull();
    exec.failWith(new Error('ENOENT'));
    expect(await store.load('prod')).toBeNull();

    exec.respond('', 44);
    await expect(store.remove('prod')).resolves.toBeUndefined();
    exec.respond('', 1);
    await expect(store.remove('prod')).rejects.toThrow(AuthError);
  });
});

describe('Secret Service backend (injected exec, no real keyring)', () => {
  it('pipes the secret through stdin and looks up by service/profile attributes', async () => {
    const exec = new ExecCall();
    const store = new SecretServiceStore(exec.run);
    const credentials = makeCredentials({ profile: 'prod' });
    await store.save('prod', credentials);
    expect(exec.calls[0].file).toBe('secret-tool');
    expect(exec.calls[0].args).toEqual([
      'store',
      '--label',
      'TKO CLI credentials (prod)',
      'service',
      'tko-cli',
      'profile',
      'prod',
    ]);
    expect(exec.calls[0].options?.input).toBe(serializeCredentials(credentials));

    exec.respond(serializeCredentials(credentials));
    expect(await store.load('prod')).toEqual(credentials);
    expect(exec.calls.at(-1)?.args).toEqual(['lookup', 'service', 'tko-cli', 'profile', 'prod']);

    exec.respond('', 1); // no matching secret
    expect(await store.load('prod')).toBeNull();
  });
});

describe('Windows Credential Manager backend (injected exec, no real store)', () => {
  it('reads/writes via powershell with target and secret passed through env', async () => {
    const exec = new ExecCall();
    const store = new WindowsCredentialStore(exec.run, 'powershell');
    const credentials = makeCredentials({ profile: 'prod' });
    await store.save('prod', credentials);
    expect(exec.calls[0].file).toBe('powershell');
    expect(exec.calls[0].options?.env?.TKO_WINCRED_TARGET).toBe('tko-cli:prod');
    expect(exec.calls[0].options?.env?.TKO_WINCRED_SECRET).toBe(serializeCredentials(credentials));
    expect(exec.calls[0].args.join(' ')).toContain('TkoCred');

    exec.respond(serializeCredentials(credentials));
    expect(await store.load('prod')).toEqual(credentials);

    exec.respond('', 1);
    expect(await store.load('prod')).toBeNull();
  });
});
