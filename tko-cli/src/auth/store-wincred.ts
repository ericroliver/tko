import { AuthError } from './errors.js';
import { runCommand, type ExecFn } from './exec.js';
import { parseStoredCredentials, serializeCredentials, type SecretStore } from './store.js';
import type { StoredCredentials } from './types.js';

const CRED_TYPE_GENERIC = 1;
const CRED_PERSIST_LOCAL_MACHINE = 2;
/** ERROR_NOT_FOUND from advapi32 when the credential does not exist. */
const ERROR_NOT_FOUND = 1168;

const CSHARP_HELPERS = `
using System;
using System.Runtime.InteropServices;
using System.Text;

public static class TkoCred {
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  public struct CREDENTIAL {
    public UInt32 Flags;
    public UInt32 Type;
    public string TargetName;
    public string Comment;
    public System.Runtime.InteropServices.ComTypes.FILETIME LastWritten;
    public UInt32 CredentialBlobSize;
    public IntPtr CredentialBlob;
    public UInt32 Persist;
    public UInt32 AttributeCount;
    public IntPtr Attributes;
    public string TargetAlias;
    public string UserName;
  }

  [DllImport("advapi32.dll", EntryPoint = "CredWriteW", CharSet = CharSet.Unicode, SetLastError = true)]
  private static extern bool CredWrite(ref CREDENTIAL credential, UInt32 flags);

  [DllImport("advapi32.dll", EntryPoint = "CredReadW", CharSet = CharSet.Unicode, SetLastError = true)]
  private static extern bool CredRead(string target, UInt32 type, UInt32 flags, out IntPtr credentialPtr);

  [DllImport("advapi32.dll", EntryPoint = "CredDeleteW", CharSet = CharSet.Unicode, SetLastError = true)]
  private static extern bool CredDelete(string target, UInt32 type, UInt32 flags);

  [DllImport("advapi32.dll")]
  private static extern void CredFree(IntPtr buffer);

  public static void Write(string target, string secret) {
    byte[] blob = Encoding.UTF8.GetBytes(secret);
    IntPtr blobPtr = Marshal.AllocHGlobal(blob.Length);
    try {
      Marshal.Copy(blob, 0, blobPtr, blob.Length);
      CREDENTIAL credential = new CREDENTIAL {
        Flags = 0,
        Type = ${CRED_TYPE_GENERIC},
        TargetName = target,
        Comment = "TKO CLI OIDC credentials",
        CredentialBlobSize = (UInt32)blob.Length,
        CredentialBlob = blobPtr,
        Persist = ${CRED_PERSIST_LOCAL_MACHINE},
        AttributeCount = 0,
        Attributes = IntPtr.Zero,
        TargetAlias = null,
        UserName = Environment.UserName
      };
      if (!CredWrite(ref credential, 0)) {
        throw new Exception("CredWrite failed with error " + Marshal.GetLastWin32Error());
      }
    } finally {
      Marshal.FreeHGlobal(blobPtr);
    }
  }

  public static string Read(string target) {
    IntPtr credentialPtr;
    if (!CredRead(target, ${CRED_TYPE_GENERIC}, 0, out credentialPtr)) {
      int error = Marshal.GetLastWin32Error();
      if (error == ${ERROR_NOT_FOUND}) return "";
      throw new Exception("CredRead failed with error " + error);
    }
    try {
      CREDENTIAL credential = (CREDENTIAL)Marshal.PtrToStructure(credentialPtr, typeof(CREDENTIAL));
      byte[] blob = new byte[credential.CredentialBlobSize];
      if (blob.Length > 0) {
        Marshal.Copy(credential.CredentialBlob, blob, 0, blob.Length);
      }
      return Encoding.UTF8.GetString(blob);
    } finally {
      CredFree(credentialPtr);
    }
  }

  public static void Delete(string target) {
    if (!CredDelete(target, ${CRED_TYPE_GENERIC}, 0)) {
      int error = Marshal.GetLastWin32Error();
      if (error == ${ERROR_NOT_FOUND}) return;
      throw new Exception("CredDelete failed with error " + error);
    }
  }
}`;

function powershellScript(operation: 'Read' | 'Write' | 'Delete'): string {
  // Target and payload arrive via environment variables to avoid any quoting
  // issues with profile names or JSON in the command line.
  return [
    '$ErrorActionPreference = "Stop"',
    `Add-Type -TypeDefinition @'\n${CSHARP_HELPERS}\n'@`,
    `$target = $env:TKO_WINCRED_TARGET`,
    operation === 'Write'
      ? `[TkoCred]::Write($target, $env:TKO_WINCRED_SECRET)`
      : `[TkoCred]::${operation}($target)`,
    operation === 'Read' ? `Write-Output ([TkoCred]::Read($target))` : '',
  ]
    .filter((line) => line.length > 0)
    .join('\n');
}

/**
 * Windows Credential Manager backend. Uses Windows PowerShell (always present
 * on supported Windows versions) with P/Invoke into advapi32 CredWrite/
 * CredRead/CredDelete. The credentials blob travels via environment variable,
 * never the command line.
 */
export class WindowsCredentialStore implements SecretStore {
  readonly name = 'windows-credential-manager';

  constructor(
    private readonly exec: ExecFn = runCommand,
    private readonly powershell = 'powershell'
  ) {}

  private target(profile: string): string {
    return `tko-cli:${profile}`;
  }

  private args(script: string): string[] {
    return ['-NoProfile', '-NonInteractive', '-Command', script];
  }

  async isAvailable(): Promise<boolean> {
    try {
      const result = await this.exec(
        this.powershell,
        this.args('$PSVersionTable.PSVersion.Major'),
        { timeoutMs: 15_000 }
      );
      return result.status === 0;
    } catch {
      return false;
    }
  }

  async load(profile: string): Promise<StoredCredentials | null> {
    try {
      const result = await this.exec(this.powershell, this.args(powershellScript('Read')), {
        env: { TKO_WINCRED_TARGET: this.target(profile) },
        timeoutMs: 15_000,
      });
      if (result.status !== 0) return null;
      const payload = result.stdout.trim();
      if (!payload) return null;
      return parseStoredCredentials(payload);
    } catch {
      return null;
    }
  }

  async save(profile: string, credentials: StoredCredentials): Promise<void> {
    const result = await this.exec(this.powershell, this.args(powershellScript('Write')), {
      env: {
        TKO_WINCRED_TARGET: this.target(profile),
        TKO_WINCRED_SECRET: serializeCredentials(credentials),
      },
      timeoutMs: 15_000,
    });
    if (result.status !== 0) {
      throw new AuthError(
        'no-secure-store',
        `Windows Credential Manager write failed: ${result.stderr.trim() || `exit ${result.status}`}`
      );
    }
  }

  async remove(profile: string): Promise<void> {
    const result = await this.exec(this.powershell, this.args(powershellScript('Delete')), {
      env: { TKO_WINCRED_TARGET: this.target(profile) },
      timeoutMs: 15_000,
    });
    if (result.status !== 0) {
      throw new AuthError(
        'no-secure-store',
        `Windows Credential Manager delete failed: ${result.stderr.trim() || `exit ${result.status}`}`
      );
    }
  }
}
