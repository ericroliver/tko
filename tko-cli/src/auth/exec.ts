import { spawn } from 'node:child_process';

export interface ExecOptions {
  /** Text written to the child's stdin (stream closed immediately after). */
  input?: string;
  /** Extra environment variables for the child process. */
  env?: Record<string, string>;
  /** Kill the child after this many ms (default 15000). */
  timeoutMs?: number;
}

export interface ExecResult {
  status: number | null;
  stdout: string;
  stderr: string;
}

/** Injectable runner for secret-store backends (tests use a fake). */
export type ExecFn = (
  file: string,
  args: string[],
  options?: ExecOptions
) => Promise<ExecResult>;

const DEFAULT_TIMEOUT_MS = 15_000;

/**
 * Promise-based child process runner used by the secret-store backends.
 * Rejects on spawn errors (e.g. ENOENT when the helper binary is missing),
 * kills and fails on timeout, otherwise resolves with collected output.
 */
export function runCommand(
  file: string,
  args: string[],
  options: ExecOptions = {}
): Promise<ExecResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(file, args, {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: options.env ? { ...process.env, ...options.env } : process.env,
    });
    let stdout = '';
    let stderr = '';
    let settled = false;
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
    }, options.timeoutMs ?? DEFAULT_TIMEOUT_MS);

    const fail = (error: Error): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(error);
    };

    child.stdout?.on('data', (chunk: Buffer) => {
      stdout += chunk.toString();
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      stderr += chunk.toString();
    });
    child.on('error', (error) => fail(error));
    child.on('close', (status) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ status, stdout, stderr });
    });
    // EPIPE when the helper exits before consuming stdin — never fatal here.
    child.stdin?.on('error', () => undefined);
    child.stdin?.end(options.input ?? '');
  });
}
