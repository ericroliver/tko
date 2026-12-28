#!/usr/bin/env node

/**
 * TKO MCP Server
 *
 * A minimal task management system for LLM agents exposed as an MCP server.
 */

import { initializeDatabase } from './db/init.js';
import { TaskService, CommentService, LinkService, QueueService } from './services/index.js';
import { createMcpServer } from './server/mcp-server.js';
import { startStdioServer } from './server/stdio.js';
import { startHttpServer } from './server/http.js';
import { loadAuthConfig } from './auth/index.js';
import { logger } from './utils/index.js';
import { EventBus } from './events/event-bus.js';
import type { SignalRBroadcaster } from './events/signalr-broadcaster.js';

// Module-level reference for graceful shutdown
let signalrBroadcaster: SignalRBroadcaster | null = null;

/**
 * Main entry point for TKO MCP Server
 */
async function main() {
  try {
    // Load configuration from environment variables
    let mode = (process.env.TKO_MODE ?? process.env.TINYTASK_MODE) || 'both';
    const dbPath =
      (process.env.TKO_DB_PATH ?? process.env.TINYTASK_DB_PATH) || './data/tinytask.db';
    const port = parseInt((process.env.TKO_PORT ?? process.env.TINYTASK_PORT) || '3000', 10);
    const host = (process.env.TKO_HOST ?? process.env.TINYTASK_HOST) || '0.0.0.0';
    const logLevelEnv = (process.env.TKO_LOG_LEVEL ?? process.env.TINYTASK_LOG_LEVEL) || 'info';

    // Mode normalization - handle legacy 'sse' mode
    if (mode === 'sse') {
      logger.warn('⚠️  TKO_MODE=sse is deprecated. Use TKO_MODE=http with TKO_ENABLE_SSE=true');
      mode = 'http';
      if (!(process.env.TKO_ENABLE_SSE ?? process.env.TINYTASK_ENABLE_SSE)) {
        process.env.TKO_ENABLE_SSE = 'true';
      }
    }

    // Validate mode
    if (!['stdio', 'http', 'both'].includes(mode)) {
      throw new Error(`Invalid mode: ${mode}. Must be stdio, http, or both`);
    }

    // Validate port for HTTP mode
    if ((mode === 'http' || mode === 'both') && (isNaN(port) || port < 1 || port > 65535)) {
      throw new Error(`Invalid port: ${port}. Must be between 1 and 65535`);
    }

    // Load auth configuration — fails closed (refuses to start) in required
    // mode when TKO_OIDC_ISSUER is missing/invalid.
    const auth = loadAuthConfig();

    // Determine actual transport for display
    const enableSse = (process.env.TKO_ENABLE_SSE ?? process.env.TINYTASK_ENABLE_SSE) === 'true';
    const httpTransport = enableSse ? 'SSE (legacy)' : 'Streamable HTTP';

    // SignalR config (for banner display — broadcaster created after DB init)
    const signalrHubUrl =
      (process.env.TKO_SIGNALR_HUB_URL ?? process.env.TINYTASK_SIGNALR_HUB_URL) || '';
    const signalrGroup =
      (process.env.TKO_SIGNALR_GROUP ?? process.env.TINYTASK_SIGNALR_GROUP) || '';

    // Print startup banner
    logger.info('='.repeat(50));
    logger.info('TKO MCP Server');
    logger.info('='.repeat(50));
    logger.info(`Mode: ${mode}`);
    if (mode === 'http' || mode === 'both') {
      logger.info(`HTTP Transport: ${httpTransport}`);
    }
    logger.info(`Database: ${dbPath}`);
    logger.info(`Log Level (env): ${logLevelEnv}`);
    logger.info(`Log Level (actual): ${logger.getLevelName()}`);
    logger.info(
      auth.mode === 'required'
        ? `Auth: required (OIDC issuer: ${auth.issuer}, audience: ${auth.audience})`
        : 'Auth: legacy-local (unauthenticated — all callers trusted)'
    );
    if (mode === 'http' || mode === 'both') {
      logger.info(`Host: ${host}`);
      logger.info(`Port: ${port}`);
    }
    if (signalrHubUrl) {
      logger.info(`SignalR Hub: ${signalrHubUrl}`);
      if (signalrGroup) {
        logger.info(`SignalR Group: ${signalrGroup}`);
      }
    } else {
      logger.info('SignalR: disabled');
    }
    logger.info('='.repeat(50));

    // Auth mode warnings (prominent, once at startup)
    if (auth.mode === 'legacy-local') {
      logger.warn(
        '⚠️  AUTH IS DISABLED (legacy-local mode): every caller is trusted and every actor name is ' +
          'self-declared. Set TKO_AUTH_MODE=required with TKO_OIDC_ISSUER to enforce OIDC bearer auth.'
      );
    }
    if (auth.mode === 'required' && (mode === 'stdio' || mode === 'both')) {
      logger.warn(
        '⚠️  TKO_AUTH_MODE=required with the stdio transport: stdio callers cannot present bearer ' +
          'tokens, so the stdio channel runs with full local trust (dev workflows only). ' +
          'Do not use stdio in authenticated deployments.'
      );
    }

    // Test trace logging
    logger.trace('Trace logging is active - this message should only appear at TRACE level');
    logger.debug('Debug logging is active - this message should appear at DEBUG and TRACE levels');

    // Initialize database
    console.error('Initializing database...');
    const db = initializeDatabase(dbPath);
    console.error('✓ Database initialized');

    // Read remaining SignalR configuration
    const signalrLogLevel =
      (process.env.TKO_SIGNALR_LOG_LEVEL ?? process.env.TINYTASK_SIGNALR_LOG_LEVEL) ||
      'Information';
    const parsedMaxQueue = Number.parseInt(
      (process.env.TKO_SIGNALR_MAX_QUEUE ?? process.env.TINYTASK_SIGNALR_MAX_QUEUE) || '500',
      10
    );
    const signalrMaxQueue = Number.isFinite(parsedMaxQueue) ? parsedMaxQueue : 500;
    const parsedReconnectDelay = Number.parseInt(
      (process.env.TKO_SIGNALR_RECONNECT_DELAY ?? process.env.TINYTASK_SIGNALR_RECONNECT_DELAY) ||
        '5000',
      10
    );
    const signalrReconnectDelay = Number.isFinite(parsedReconnectDelay)
      ? parsedReconnectDelay
      : 5000;

    // Create EventBus (always — services emit to it, broadcaster subscribes if configured)
    const eventBus = new EventBus();

    // If SignalR hub URL is configured, create and start the broadcaster
    if (signalrHubUrl) {
      console.error('Starting SignalR broadcaster...');
      const { SignalRBroadcaster } = await import('./events/signalr-broadcaster.js');
      signalrBroadcaster = new SignalRBroadcaster({
        hubUrl: signalrHubUrl,
        group: signalrGroup || undefined,
        logLevel: signalrLogLevel as 'Information' | 'Warning' | 'Error',
        maxQueueSize: signalrMaxQueue,
        reconnectDelay: signalrReconnectDelay,
      });

      // Subscribe broadcaster to all events
      eventBus.on('*', (event) => signalrBroadcaster?.broadcast(event));

      await signalrBroadcaster.start();
      console.error('✓ SignalR broadcaster started');
    } else {
      console.error('SignalR broadcasting disabled (TKO_SIGNALR_HUB_URL not set)');
    }

    // Create services
    console.error('Creating services...');
    const taskService = new TaskService(db, eventBus);
    const commentService = new CommentService(db, eventBus);
    const linkService = new LinkService(db, eventBus);
    const queueService = new QueueService(db, eventBus);
    console.error('✓ Services created');

    // Create MCP server
    console.error('Creating MCP server...');
    const server = createMcpServer(taskService, commentService, linkService, queueService);
    console.error('✓ MCP server created');

    // Start appropriate transport(s)
    if (mode === 'stdio' || mode === 'both') {
      console.error('Starting stdio transport...');
      // Note: startStdioServer is a blocking call in stdio-only mode
      // In 'both' mode, we start it without awaiting to allow SSE to start too
      if (mode === 'both') {
        // Start stdio in background, don't await
        startStdioServer(server).catch((error) => {
          console.error('Stdio transport error:', error);
        });
        console.error('✓ Stdio transport started');
      } else {
        // Stdio-only mode, await it (it will block)
        await startStdioServer(server);
      }
    }

    if (mode === 'http' || mode === 'both') {
      console.error('Starting HTTP transport...');
      await startHttpServer(taskService, commentService, linkService, queueService, {
        port,
        host,
        auth,
      });
      console.error('✓ HTTP transport started');
    }

    console.error('='.repeat(50));
    console.error('Server ready!');
    console.error('='.repeat(50));
  } catch (error) {
    console.error('='.repeat(50));
    console.error('Failed to start server:', error);
    console.error('='.repeat(50));
    process.exit(1);
  }
}

/**
 * Handle graceful shutdown
 */
function setupShutdownHandlers() {
  const shutdown = async (signal: string) => {
    console.error(`\nReceived ${signal}, shutting down gracefully...`);

    // Stop SignalR broadcaster if running
    if (signalrBroadcaster) {
      try {
        await signalrBroadcaster.stop();
        console.error('✓ SignalR broadcaster stopped');
      } catch (error) {
        console.error('SignalR broadcaster stop error:', error);
      }
    }

    process.exit(0);
  };

  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
}

/**
 * Handle uncaught errors
 */
process.on('uncaughtException', (error) => {
  console.error('Uncaught exception:', error);
  process.exit(1);
});

process.on('unhandledRejection', (reason, promise) => {
  console.error('Unhandled rejection at:', promise, 'reason:', reason);
  process.exit(1);
});

// Setup shutdown handlers
setupShutdownHandlers();

// Start the server
main();
