import { version } from '../version.js';
/**
 * MCP Server factory
 * Creates and configures the MCP server with all tools and resources
 */

import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { TaskService, CommentService, LinkService, QueueService } from '../services/index.js';
import { registerToolHandlers } from '../tools/index.js';
import { registerResourceHandlers } from '../resources/index.js';
import type { AuthContext } from '../auth/index.js';

/**
 * Create and configure an MCP server with all tools and resources
 *
 * @param authCtx per-request auth context (TKO 2). The HTTP transports create
 *   one per request/session from the verified bearer token; stdio runs with
 *   legacy (local OS) trust and passes none.
 */
export function createMcpServer(
  taskService: TaskService,
  commentService: CommentService,
  linkService: LinkService,
  queueService: QueueService,
  authCtx?: AuthContext
): Server {
  // Create server with capabilities
  const server = new Server(
    {
      name: 'tko-mcp',
      version,
    },
    {
      capabilities: {
        tools: {},
        resources: {},
      },
    }
  );

  // Register all tool handlers
  registerToolHandlers(server, taskService, commentService, linkService, queueService, authCtx);

  // Register all resource handlers
  registerResourceHandlers(server, taskService, commentService, linkService, queueService, authCtx);

  return server;
}
