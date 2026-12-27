import { runCommand, type ExecFn, type ExecOptions, type ExecResult } from '../../../src/auth/exec.js';

export interface ExecRecord {
  file: string;
  args: string[];
  options?: ExecOptions;
}

/**
 * Test double for the child-process runner used by secret-store backends.
 * Scripts responses per call; never spawns a real keychain/keyring helper.
 */
export class ExecCall {
  readonly calls: ExecRecord[] = [];
  private queue: Array<{ status: number; stdout: string }> = [];
  private failure: Error | null = null;

  /** Queue the result for the next call. */
  respond(stdout: string, status = 0): void {
    this.queue.push({ status, stdout });
  }

  failWith(error: Error): void {
    this.failure = error;
  }

  run: ExecFn = async (file, args, options) => {
    this.calls.push({ file, args, options });
    if (this.failure) {
      const error = this.failure;
      this.failure = null;
      throw error;
    }
    const next = this.queue.shift() ?? { status: 0, stdout: '' };
    const result: ExecResult = { status: next.status, stdout: next.stdout, stderr: '' };
    return result;
  };
}

// Keep the real runner referenced so tree-shakers/linters do not complain that
// the module is only used for types in test builds.
void runCommand;
