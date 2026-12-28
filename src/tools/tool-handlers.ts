/**
 * MCP tool handlers using SDK 0.5.0 API
 * Implements ListTools and CallTool request handlers
 */

import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { TaskService, CommentService, LinkService, QueueService } from '../services/index.js';
import { toolDefinitions, toolSchemas } from './tool-definitions.js';
import { logger } from '../utils/index.js';
import {
  AuditLogger,
  assertAllowed,
  resolveActor,
  type AuthContext,
  type PolicyAction,
} from '../auth/index.js';
import { AuthError } from '../auth/index.js';

/**
 * Tool policy catalog (TKO 2).
 *
 * Every tool is classified with a policy action; unclassified tools are
 * denied by default in required mode. `actorFields` are overwritten with the
 * server-resolved actor (verified identity -> alias) so callers cannot
 * spoof attribution. `targetFields` are routing metadata (assignment
 * destinations) validated separately where ownership rules apply.
 */
interface ToolPolicySpec {
  action: PolicyAction;
  actorFields?: string[];
  targetFields?: string[];
}

const TOOL_POLICY: Record<string, ToolPolicySpec> = {
  // Tasks
  create_task: { action: 'write', actorFields: ['created_by'], targetFields: ['assigned_to'] },
  create_subtask: { action: 'write', actorFields: ['created_by'], targetFields: ['assigned_to'] },
  update_task: { action: 'write', actorFields: ['updated_by'], targetFields: ['assigned_to'] },
  delete_task: { action: 'delete' },
  archive_task: { action: 'manage' },
  get_task: { action: 'read' },
  get_task_history: { action: 'read' },
  list_tasks: { action: 'read' },
  get_my_queue: { action: 'read', actorFields: ['agent_name'] },
  signup_for_task: { action: 'write', actorFields: ['agent_name'] },
  move_task: { action: 'write', actorFields: ['current_agent'], targetFields: ['new_agent'] },
  get_subtasks: { action: 'read' },
  get_task_with_subtasks: { action: 'read' },
  move_subtask: { action: 'write' },
  // Comments
  add_comment: { action: 'write', actorFields: ['created_by'] },
  update_comment: { action: 'write' },
  delete_comment: { action: 'write' },
  list_comments: { action: 'read' },
  get_comment: { action: 'read' },
  move_comment: { action: 'write' },
  // Links
  add_link: { action: 'write', actorFields: ['created_by'] },
  update_link: { action: 'write' },
  delete_link: { action: 'write' },
  list_links: { action: 'read' },
  // Queues
  list_queues: { action: 'read' },
  get_queue_stats: { action: 'read' },
  add_task_to_queue: { action: 'write' },
  remove_task_from_queue: { action: 'write' },
  move_task_to_queue: { action: 'write' },
  get_queue_tasks: { action: 'read' },
  clear_queue: { action: 'manage' },
};

/** Infer the audit resource type from a tool name. */
function resourceTypeFor(toolName: string): string {
  if (toolName.startsWith('create_subtask') || toolName.includes('subtask')) return 'task';
  if (toolName.includes('comment')) return 'comment';
  if (toolName.includes('link')) return 'link';
  if (toolName.includes('queue')) return 'queue';
  return 'task';
}

/** Best-effort resource id from tool arguments for audit records. */
function resourceIdFor(args: Record<string, unknown>): string | number | undefined {
  const candidate =
    args.task_id ?? args.id ?? args.subtask_id ?? args.comment_id ?? args.parent_task_id;
  if (typeof candidate === 'number') return candidate;
  if (typeof candidate === 'string') return candidate;
  return undefined;
}
import {
  createTaskHandler,
  updateTaskHandler,
  getTaskHandler,
  getTaskHistoryHandler,
  deleteTaskHandler,
  archiveTaskHandler,
  listTasksHandler,
  getMyQueueHandler,
  signupForTaskHandler,
  moveTaskHandler,
  createSubtaskHandler,
  getSubtasksHandler,
  getTaskWithSubtasksHandler,
  moveSubtaskHandler,
} from './task-tools.js';
import {
  addCommentHandler,
  updateCommentHandler,
  deleteCommentHandler,
  listCommentsHandler,
  getCommentHandler,
  moveCommentHandler,
} from './comment-tools.js';
import {
  addLinkHandler,
  updateLinkHandler,
  deleteLinkHandler,
  listLinksHandler,
} from './link-tools.js';
import {
  listQueuesHandler,
  getQueueStatsHandler,
  addTaskToQueueHandler,
  removeTaskFromQueueHandler,
  moveTaskToQueueHandler,
  getQueueTasksHandler,
  clearQueueHandler,
} from './queue-tools.js';
import type {
  CreateTaskParams,
  UpdateTaskParams,
  GetTaskParams,
  GetTaskHistoryParams,
  DeleteTaskParams,
  ArchiveTaskParams,
  ListTasksParams,
  GetMyQueueParams,
  SignupForTaskParams,
  MoveTaskParams,
  CreateSubtaskParams,
  GetSubtasksParams,
  GetTaskWithSubtasksParams,
  MoveSubtaskParams,
  AddCommentParams,
  UpdateCommentParams,
  DeleteCommentParams,
  ListCommentsParams,
  GetCommentParams,
  MoveCommentParams,
  AddLinkParams,
  UpdateLinkParams,
  DeleteLinkParams,
  ListLinksParams,
  GetQueueStatsParams,
  AddTaskToQueueParams,
  RemoveTaskFromQueueParams,
  MoveTaskToQueueParams,
  GetQueueTasksParams,
  ClearQueueParams,
} from './handler-types.js';

/**
 * Register MCP tool handlers with the server
 *
 * @param authCtx per-request auth context (TKO 2). Undefined means legacy
 *   local trust (stdio or un-wired construction): all tools allowed, actor
 *   fields pass through unchanged.
 */
export function registerToolHandlers(
  server: Server,
  taskService: TaskService,
  commentService: CommentService,
  linkService: LinkService,
  queueService: QueueService,
  authCtx?: AuthContext,
  audit?: AuditLogger
): void {
  // Handler for tools/list request
  server.setRequestHandler(ListToolsRequestSchema, async () => {
    return {
      tools: toolDefinitions,
    };
  });

  // Handler for tools/call request
  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const { name, arguments: args } = request.params;
    const startTime = Date.now();

    logger.debug(`Tool call received: ${name}`);
    logger.trace('Tool call arguments', { name, args });

    try {
      // Validate arguments against schema
      const schema = toolSchemas[name as keyof typeof toolSchemas];
      if (!schema) {
        logger.warn(`Unknown tool requested: ${name}`);
        return {
          content: [
            {
              type: 'text',
              text: `Unknown tool: ${name}`,
            },
          ],
          isError: true,
        };
      }

      // Parse and validate arguments
      const validatedArgs = schema.parse(args || {});
      logger.debug(`Tool arguments validated: ${name}`);

      // ─── Authorization + actor resolution (TKO 2) ──────────
      // legacy-local (authCtx undefined) keeps the previous behaviour.
      const spec = TOOL_POLICY[name];
      if (authCtx && authCtx.mode === 'required') {
        const ctx = authCtx;
        const mutableArgs = validatedArgs as Record<string, unknown>;
        const denyResult = (message: string): {
          content: Array<{ type: 'text'; text: string }>;
          isError: true;
        } => ({ content: [{ type: 'text', text: message }], isError: true });

        try {
          if (!spec) {
            // Deny unclassified operations by default.
            throw new AuthError(
              'access_denied',
              `Access denied: tool "${name}" is not classified for authenticated use`,
              403
            );
          }

          // Server-resolved actor: overwrite actor fields with the verified
          // identity's alias; reject caller-supplied mismatches.
          for (const field of spec.actorFields ?? []) {
            const supplied = mutableArgs[field];
            const actor = resolveActor(ctx, typeof supplied === 'string' ? supplied : undefined);
            if (actor !== undefined) {
              mutableArgs[field] = actor;
            }
          }

          // Ownership-sensitive rules require the stronger 'assign' action:
          //  - move_task to a different agent than the acting identity
          //  - update_task reassigning a task currently owned by someone else
          if (name === 'move_task') {
            const current = String(mutableArgs.current_agent ?? '');
            const target = String(mutableArgs.new_agent ?? '');
            assertAllowed(ctx, target === current ? 'write' : 'assign', `task:${mutableArgs.task_id}`);
          } else if (
            name === 'update_task' &&
            mutableArgs.assigned_to !== undefined &&
            mutableArgs.assigned_to !== null
          ) {
            const task = taskService.get(Number(mutableArgs.id));
            const actor = typeof mutableArgs.updated_by === 'string' ? mutableArgs.updated_by : undefined;
            if (task && task.assigned_to && task.assigned_to !== actor) {
              assertAllowed(ctx, 'assign', `task:${mutableArgs.id}`);
            }
          } else {
            assertAllowed(ctx, spec.action, `${resourceTypeFor(name)}:${resourceIdFor(mutableArgs) ?? ''}`);
          }
        } catch (error) {
          if (error instanceof AuthError) {
            audit?.recordDenial(ctx, {
              outcome: 'deny',
              action: spec?.action ?? 'read',
              resourceType: resourceTypeFor(name),
              resourceId: resourceIdFor(validatedArgs as Record<string, unknown>),
              detail: error.message,
            });
            return denyResult(error.message);
          }
          throw error;
        }
      }

      // Route to appropriate handler
      let result;
      switch (name) {
        // Task tools
        case 'create_task':
          result = await createTaskHandler(taskService, validatedArgs as CreateTaskParams);
          break;
        case 'update_task':
          result = await updateTaskHandler(taskService, validatedArgs as UpdateTaskParams);
          break;
        case 'get_task':
          result = await getTaskHandler(taskService, validatedArgs as GetTaskParams);
          break;
        case 'get_task_history':
          result = await getTaskHistoryHandler(taskService, validatedArgs as GetTaskHistoryParams);
          break;
        case 'delete_task':
          result = await deleteTaskHandler(taskService, validatedArgs as DeleteTaskParams);
          break;
        case 'archive_task':
          result = await archiveTaskHandler(taskService, validatedArgs as ArchiveTaskParams);
          break;
        case 'list_tasks':
          result = await listTasksHandler(taskService, validatedArgs as ListTasksParams);
          break;
        case 'get_my_queue':
          result = await getMyQueueHandler(taskService, validatedArgs as GetMyQueueParams);
          break;
        case 'signup_for_task':
          result = await signupForTaskHandler(taskService, validatedArgs as SignupForTaskParams);
          break;
        case 'move_task':
          result = await moveTaskHandler(taskService, validatedArgs as MoveTaskParams);
          break;

        // Subtask tools
        case 'create_subtask':
          result = await createSubtaskHandler(taskService, validatedArgs as CreateSubtaskParams);
          break;
        case 'get_subtasks':
          result = await getSubtasksHandler(taskService, validatedArgs as GetSubtasksParams);
          break;
        case 'get_task_with_subtasks':
          result = await getTaskWithSubtasksHandler(
            taskService,
            validatedArgs as GetTaskWithSubtasksParams
          );
          break;
        case 'move_subtask':
          result = await moveSubtaskHandler(taskService, validatedArgs as MoveSubtaskParams);
          break;

        // Comment tools
        case 'add_comment':
          result = await addCommentHandler(commentService, validatedArgs as AddCommentParams);
          break;
        case 'update_comment':
          result = await updateCommentHandler(commentService, validatedArgs as UpdateCommentParams);
          break;
        case 'delete_comment':
          result = await deleteCommentHandler(commentService, validatedArgs as DeleteCommentParams);
          break;
        case 'list_comments':
          result = await listCommentsHandler(commentService, validatedArgs as ListCommentsParams);
          break;
        case 'get_comment':
          result = await getCommentHandler(commentService, validatedArgs as GetCommentParams);
          break;
        case 'move_comment':
          result = await moveCommentHandler(commentService, validatedArgs as MoveCommentParams);
          break;

        // Link tools
        case 'add_link':
          result = await addLinkHandler(linkService, validatedArgs as AddLinkParams);
          break;
        case 'update_link':
          result = await updateLinkHandler(linkService, validatedArgs as UpdateLinkParams);
          break;
        case 'delete_link':
          result = await deleteLinkHandler(linkService, validatedArgs as DeleteLinkParams);
          break;
        case 'list_links':
          result = await listLinksHandler(linkService, validatedArgs as ListLinksParams);
          break;

        // Queue tools
        case 'list_queues':
          result = await listQueuesHandler(queueService);
          break;
        case 'get_queue_stats':
          result = await getQueueStatsHandler(queueService, validatedArgs as GetQueueStatsParams);
          break;
        case 'add_task_to_queue':
          result = await addTaskToQueueHandler(queueService, validatedArgs as AddTaskToQueueParams);
          break;
        case 'remove_task_from_queue':
          result = await removeTaskFromQueueHandler(
            queueService,
            validatedArgs as RemoveTaskFromQueueParams
          );
          break;
        case 'move_task_to_queue':
          result = await moveTaskToQueueHandler(
            queueService,
            validatedArgs as MoveTaskToQueueParams
          );
          break;
        case 'get_queue_tasks':
          result = await getQueueTasksHandler(queueService, validatedArgs as GetQueueTasksParams);
          break;
        case 'clear_queue':
          result = await clearQueueHandler(queueService, validatedArgs as ClearQueueParams);
          break;

        default:
          logger.warn(`Unknown tool in switch: ${name}`);
          return {
            content: [
              {
                type: 'text',
                text: `Unknown tool: ${name}`,
              },
            ],
            isError: true,
          };
      }

      const duration = Date.now() - startTime;
      logger.info(`✅ TOOL EXECUTION COMPLETED: ${name}`, {
        duration: `${duration}ms`,
        resultType: result.isError ? 'error' : 'success',
        contentCount: result.content?.length || 0,
        timestamp: new Date().toISOString(),
      });
      logger.debug('Tool execution result details', { name, result });

      // Audit successful mutations with the verified identity (TKO 2).
      if (authCtx && authCtx.mode === 'required' && spec && !result.isError) {
        audit?.recordMutation(authCtx, {
          outcome: 'allow',
          action: spec.action,
          resourceType: resourceTypeFor(name),
          resourceId: resourceIdFor(validatedArgs as Record<string, unknown>),
          target:
            typeof (validatedArgs as Record<string, unknown>).new_agent === 'string'
              ? String((validatedArgs as Record<string, unknown>).new_agent)
              : typeof (validatedArgs as Record<string, unknown>).assigned_to === 'string'
                ? String((validatedArgs as Record<string, unknown>).assigned_to)
                : undefined,
        });
      }

      return result;
    } catch (error) {
      const duration = Date.now() - startTime;
      const errorMessage = error instanceof Error ? error.message : String(error);

      logger.error(`Tool execution failed: ${name}`, {
        error: errorMessage,
        stack: error instanceof Error ? error.stack : undefined,
        args,
        duration: `${duration}ms`,
      });

      return {
        content: [
          {
            type: 'text',
            text: `Error calling tool ${name}: ${errorMessage}`,
          },
        ],
        isError: true,
      };
    }
  });
}
