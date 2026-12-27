import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { AuthError } from './errors.js';

export interface LoopbackCallback {
  code: string;
  state: string | null;
  error?: string;
  errorDescription?: string;
}

export interface LoopbackWaiter {
  /** Local port the loopback listener is bound to (127.0.0.1). */
  port: number;
  /** Resolves with the first /callback redirect, rejects on timeout. */
  callback: Promise<LoopbackCallback>;
  close(): Promise<void>;
}

const CALLBACK_PATH = '/callback';
const DEFAULT_TIMEOUT_MS = 5 * 60_000;

function page(title: string, body: string, ok: boolean): string {
  return `<!doctype html><html><head><meta charset="utf-8"><title>${title}</title>` +
    `<style>body{font-family:sans-serif;max-width:32rem;margin:4rem auto;color:#222}` +
    `h1{font-size:1.2rem;color:${ok ? '#1a7f37' : '#c62828'}}</style></head>` +
    `<body><h1>${title}</h1><p>${body}</p></body></html>`;
}

/**
 * A minimal localhost loopback listener for the OAuth authorization code
 * redirect (RFC 8252 §7). Binds 127.0.0.1 on an ephemeral port, answers
 * exactly one /callback request, then is closed by the caller.
 */
export class LoopbackListener {
  private server: Server;
  private onResult: ((callback: LoopbackCallback) => void) | null = null;

  constructor() {
    this.server = createServer((req, res) => {
      this.handle(req, res);
    });
  }

  start(): Promise<number> {
    return new Promise((resolve, reject) => {
      this.server.once('error', reject);
      this.server.listen(0, '127.0.0.1', () => {
        const address = this.server.address();
        const port = typeof address === 'object' && address ? address.port : 0;
        resolve(port);
      });
    });
  }

  wait(onResult: (callback: LoopbackCallback) => void): void {
    this.onResult = onResult;
  }

  private handle(req: IncomingMessage, res: ServerResponse): void {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (url.pathname !== CALLBACK_PATH) {
      res.writeHead(404, { 'content-type': 'text/html; charset=utf-8' });
      res.end(page('TKO CLI', 'Unexpected request path.', false));
      return;
    }
    const params = url.searchParams;
    const error = params.get('error') ?? undefined;
    const errorDescription = params.get('error_description') ?? undefined;
    const code = params.get('code') ?? '';
    const state = params.get('state');

    if (error) {
      res.writeHead(400, { 'content-type': 'text/html; charset=utf-8' });
      res.end(
        page('Login failed', `The identity provider reported: ${error}. Return to the terminal.`, false)
      );
    } else {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(
        page(
          'Login complete',
          'TKO CLI sign-in finished. You can close this window and return to the terminal.',
          true
        )
      );
    }
    this.onResult?.({ code, state, error, errorDescription });
  }

  close(): Promise<void> {
    return new Promise((resolve) => {
      this.server.close(() => resolve());
    });
  }
}

/**
 * Starts a fresh loopback listener and waits for the authorization redirect
 * (or the timeout — the user may never finish the browser flow).
 */
export async function waitForLoopbackCallback(
  timeoutMs = DEFAULT_TIMEOUT_MS
): Promise<LoopbackWaiter> {
  const listener = new LoopbackListener();
  const port = await listener.start();
  const callback = new Promise<LoopbackCallback>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(
        new AuthError(
          'login-failed',
          'Timed out waiting for the browser login redirect. Re-run `tko auth login`.'
        )
      );
    }, timeoutMs);
    listener.wait((result) => {
      clearTimeout(timer);
      resolve(result);
    });
  });
  // Defensive: if the caller abandons the promise (e.g. login aborted), never
  // leave an unhandled rejection behind.
  callback.catch(() => undefined);
  return { port, callback, close: () => listener.close() };
}
