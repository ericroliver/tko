/**
 * Streamable HTTP transport for MCP server
 * Enables remote multi-agent access over HTTP with unified endpoint
 */

import express from 'express';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { Server as HttpServer } from 'http';
import { logger } from '../utils/index.js';
import { createMcpServer } from './mcp-server.js';
import { createRestRouter } from './rest.js';
import { generateOpenApiSpec } from './openapi.js';
import {
  createAuthMiddleware,
  createAuthContext,
  isPublicPath,
  loadAuthConfig,
  protectedResourceMetadata,
  AuditLogger,
  type AuthConfig,
} from '../auth/index.js';

/**
 * Configuration options for Streamable HTTP server
 */
export interface StreamableHttpServerOptions {
  port?: number;
  host?: string;
  /** Auth configuration (loaded from the environment when omitted). */
  auth?: AuthConfig;
  /** Audit logger for identity records (created per instance when omitted). */
  audit?: AuditLogger;
}

/**
 * Start the MCP server with Streamable HTTP transport
 * @returns The HTTP server instance for cleanup
 */
export async function startStreamableHttpServer(
  taskService: import('../services/task-service.js').TaskService,
  commentService: import('../services/comment-service.js').CommentService,
  linkService: import('../services/link-service.js').LinkService,
  queueService: import('../services/queue-service.js').QueueService,
  options?: StreamableHttpServerOptions
): Promise<HttpServer> {
  const app = express();
  const port =
    options?.port ?? parseInt((process.env.TKO_PORT ?? process.env.TINYTASK_PORT) || '3000');
  const host = options?.host ?? process.env.TKO_HOST ?? process.env.TINYTASK_HOST ?? '0.0.0.0';

  // Auth boundary configuration (TKO_AUTH_MODE). Injected by index.ts; loaded
  // from the environment when the transport is started directly (tests).
  const auth = options?.auth ?? loadAuthConfig();
  const audit = options?.audit ?? new AuditLogger();
  const authHandler = createAuthMiddleware(auth);

  // Track active one-shot request handlers so graceful shutdown can close them.
  const activeHandlers = new Set<{ transport: StreamableHTTPServerTransport; server: Server }>();

  // Middleware — bounded body size, then the auth boundary on every route
  // except the public metadata/health endpoints.
  app.use(express.json({ limit: '2mb' }));

  // Handle malformed JSON errors with 400 instead of 500
  app.use((err: Error, req: express.Request, res: express.Response, next: express.NextFunction) => {
    if (err instanceof SyntaxError && 'status' in err && err.status === 400 && 'body' in err) {
      res.status(400).json({ error: 'Invalid JSON body' });
      return;
    }
    next(err);
  });

  // CORS support
  app.use((req, res, next) => {
    res.header('Access-Control-Allow-Origin', '*');
    res.header('Access-Control-Allow-Methods', 'GET, POST, PATCH, DELETE, OPTIONS');
    res.header('Access-Control-Allow-Headers', 'Content-Type, Mcp-Session-Id, Authorization');
    if (req.method === 'OPTIONS') {
      res.sendStatus(200);
    } else {
      next();
    }
  });

  // ─── Auth boundary (TKO 1) ────────────────────────────────
  // Every route below this point requires authentication except the public
  // metadata/health endpoints. CORS preflight is answered above.
  app.use((req, res, next) => {
    if (req.method === 'OPTIONS' || isPublicPath(req.path)) {
      next();
      return;
    }
    authHandler(req, res, next);
  });

  // RFC 9728 protected resource metadata (public)
  app.get('/.well-known/oauth-protected-resource', (req, res) => {
    res.json(protectedResourceMetadata(auth, req));
  });

  // Health check endpoint
  app.get('/health', (req, res) => {
    res.json({
      status: 'healthy',
      transport: 'streamable-http',
      timestamp: new Date().toISOString(),
      database: 'connected',
      uptime: process.uptime(),
      sessionCount: activeHandlers.size,
    });
  });

  // REST API adapter for Shogun test coverage
  app.use(
    '/api/v1',
    createRestRouter(taskService, commentService, linkService, queueService, { auth, audit })
  );

  // OpenAPI specification endpoint (public — spec only, no data)
  app.get('/openapi.json', (_req, res) => {
    res.json(generateOpenApiSpec());
  });

  // Unified MCP endpoint
  app.use('/mcp', async (req, res) => {
    const startTime = Date.now();

    logger.info('🌐 STREAMABLE HTTP REQUEST', {
      method: req.method,
      currentSessionCount: activeHandlers.size,
      clientIp: req.ip,
      timestamp: new Date().toISOString(),
    });

    // Stateless mode: a fresh transport + server per request, closed when the
    // response finishes. Session identifiers are never credentials; identity
    // is re-verified from the bearer token on every request.
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    const requestContext = createAuthContext(auth, req.authPrincipal ?? null, req.correlationId);
    const sessionServer = createMcpServer(
      taskService,
      commentService,
      linkService,
      queueService,
      requestContext
    );

    activeHandlers.add({ transport, server: sessionServer });

    logger.info('✨ CREATING STATELESS REQUEST HANDLER', {
      correlationId: requestContext.correlationId,
      timestamp: new Date().toISOString(),
    });

    await sessionServer.connect(transport);

    // Guaranteed close when the response ends (including streaming GETs).
    res.on('close', () => {
      activeHandlers.forEach((entry) => {
        if (entry.transport === transport) {
          activeHandlers.delete(entry);
        }
      });
      transport.close().catch((err: unknown) => {
        logger.error('Error closing request transport', {
          error: err instanceof Error ? err.message : String(err),
        });
      });
      sessionServer.close().catch((err: unknown) => {
        logger.error('Error closing request server', {
          error: err instanceof Error ? err.message : String(err),
        });
      });
    });

    try {
      logger.info('🔄 HANDLING REQUEST VIA TRANSPORT', {
        correlationId: requestContext.correlationId,
        method: req.method,
        timestamp: new Date().toISOString(),
      });

      // Let the transport handle the request/response
      // Pass the pre-parsed body from Express middleware to avoid double-parsing
      await transport.handleRequest(req, res, req.body);

      const duration = Date.now() - startTime;

      logger.info('✅ REQUEST COMPLETED', {
        correlationId: requestContext.correlationId,
        duration: `${duration}ms`,
        statusCode: res.statusCode,
        timestamp: new Date().toISOString(),
      });
    } catch (error) {
      const duration = Date.now() - startTime;

      logger.error('❌ REQUEST FAILED', {
        correlationId: requestContext.correlationId,
        duration: `${duration}ms`,
        error: error instanceof Error ? error.message : String(error),
        stack: error instanceof Error ? error.stack : undefined,
        timestamp: new Date().toISOString(),
      });

      if (!res.headersSent) {
        res.status(500).json({ error: 'Failed to process request' });
      }
    }
  });

  // 404 handler
  app.use((req, res) => {
    res.status(404).json({ error: 'Not found' });
  });

  // Error handler
  app.use(
    (err: Error, req: express.Request, res: express.Response, _next: express.NextFunction) => {
      logger.error('Server error', {
        error: err.message,
        stack: err.stack,
        path: req.path,
        method: req.method,
      });
      res.status(500).json({ error: 'Internal server error' });
    }
  );

  // Start server
  const httpServer = app.listen(port, host, () => {
    logger.info('TKO MCP server running on Streamable HTTP');
    logger.info(`URL: http://${host}:${port}/mcp`);
    logger.info(`Health: http://${host}:${port}/health`);
    logger.info(
      `Database: ${(process.env.TKO_DB_PATH ?? process.env.TINYTASK_DB_PATH) || './data/tinytask.db'}`
    );
    logger.info('Mode: Streamable HTTP');
    logger.info('Press Ctrl+C to stop');
  });

  // Configure HTTP timeouts
  httpServer.timeout = 120000; // 2 minute timeout for requests
  httpServer.keepAliveTimeout = 65000; // 65 seconds
  httpServer.headersTimeout = 66000; // Slightly longer than keepAliveTimeout

  logger.info('HTTP timeouts configured for Streamable HTTP transport');

  // Graceful shutdown
  const shutdown = async () => {
    logger.info('Shutting down Streamable HTTP server...');
    httpServer.close(async () => {
      logger.info('Server closed');

      // Close all active one-shot request handlers
      for (const [index, handler] of Array.from(activeHandlers.entries()).entries()) {
        logger.info(`Closing request handler: ${index}`);
        await handler[1].server.close().catch((err) => {
          logger.error(`Error closing request handler ${index}`, { error: err });
        });
      }
      activeHandlers.clear();

      process.exit(0);
    });

    // Force close after 5 seconds
    setTimeout(() => {
      logger.warn('Forced shutdown after timeout');
      process.exit(1);
    }, 5000);
  };

  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);

  return httpServer;
}
