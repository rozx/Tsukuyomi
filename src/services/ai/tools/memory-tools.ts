import { parseLimit, parseNonNegativeInt } from 'src/services/agent-base/tool-args';
import { toolErrorJson, caughtToolErrorJson, checkedToolBookContext } from './tool-feedback';
import {
  deleteMemory,
  listMemories,
  saveMemory,
  searchMemories,
  type MemorySaveResult,
} from 'src/services/agent-base/memories';
import { describeTool, toolDefinition } from 'src/services/agent-base/tool-descriptions';
import { AGENT_LOCALE, translateText } from 'src/i18n/translate';
import type { AppLocale } from 'src/models/locale';
import { MemoryService } from 'src/services/memory-service';
import { parseToolArgs, type ToolDefinition, type ToolContext } from './types';

/**
 * 记忆工具。排序分页、检索、校验与写入都在基底（agent-base/memories），与外部 Agent 的
 * list_memories / search_memories / upsert_memory / delete_memories 共用；这里只解析参数、
 * 保留站内的默认值（每页 20 条、按最后访问时间排序、搜索套用相关度阈值且必须给查询）、
 * 上报操作并把结果写成工具 JSON。
 */

/** 搜索最多返回的条数，与翻译时每块注入的记忆条数一致 */
const SEARCH_LIMIT = 8;

type MemoryIssue = Extract<MemorySaveResult, { ok: false }>['reason'];

/** 把基底校验 / 查找没通过的原因写成站内工具的错误 JSON */
function memoryIssueJson(reason: MemoryIssue, memoryId: unknown): string {
  switch (reason) {
    case 'CONTENT_REQUIRED':
      return toolErrorJson('MEMORY_CONTENT_REQUIRED', 'aiEntityFeedback.memoryContentRequired');
    case 'SUMMARY_REQUIRED':
      return toolErrorJson('MEMORY_SUMMARY_REQUIRED', 'aiEntityFeedback.memorySummaryRequired');
    case 'ID_REQUIRED':
      return toolErrorJson('MEMORY_ID_REQUIRED', 'aiEntityFeedback.memoryIdRequired');
    case 'NOT_FOUND':
      return toolErrorJson('MEMORY_NOT_FOUND', 'aiEntityFeedback.memoryMissing', {
        id: typeof memoryId === 'string' ? memoryId : '',
      });
  }
}

function createListMemoriesHandler(toolName: 'list_memories') {
  return async (args: Record<string, unknown>, context: ToolContext) => {
    const { bookId, onAction } = context;
    const parsedArgs = parseToolArgs<{
      offset?: number;
      limit?: number;
      sort_by?: string;
      include_content?: boolean;
    }>(args);
    if (!bookId) {
      return toolErrorJson('BOOK_ID_REQUIRED', 'aiEntityFeedback.bookRequired');
    }

    const {
      offset = 0,
      limit = 20,
      sort_by = 'lastAccessedAt',
      include_content = false,
    } = parsedArgs;

    const validOffset = parseNonNegativeInt(offset, 0);
    const validLimit = parseLimit(limit, 20, 100);
    const validSortBy = sort_by === 'createdAt' ? 'createdAt' : 'lastAccessedAt';
    const includeContent = Boolean(include_content);

    try {
      const { memories: page, total } = await listMemories(bookId, {
        sortBy: validSortBy,
        offset: validOffset,
        limit: validLimit,
      });

      if (onAction) {
        onAction({
          type: 'read',
          entity: 'memory',
          data: {
            offset: validOffset,
            limit: validLimit,
            sort_by: validSortBy,
            include_content: includeContent,
            tool_name: toolName,
            found_memory_ids: page.map((m) => m.id),
          },
        });
      }

      return JSON.stringify({
        success: true,
        memories: page.map((m) => {
          const base = {
            id: m.id,
            summary: m.summary,
            createdAt: m.createdAt,
            lastAccessedAt: m.lastAccessedAt,
          };

          return includeContent ? { ...base, content: m.content } : base;
        }),
        count: page.length,
        total,
        offset: validOffset,
        limit: validLimit,
        sort_by: validSortBy,
      });
    } catch (error) {
      return caughtToolErrorJson(error, 'MEMORY_LIST_FAILED', 'aiEntityFeedback.memoryListFailed');
    }
  };
}

/** 搜索与写入类工具共用的前置：确认有 bookId，带上执行语言与参数里的 memory_id */
function memoryHandler(
  handler: (
    args: Record<string, unknown>,
    context: ToolContext & { bookId: string; language: AppLocale; memory_id: string },
  ) => Promise<string>,
): ToolDefinition['handler'] {
  return (args, context) => {
    const checked = checkedToolBookContext(context);
    if ('error' in checked) return checked.error;
    return handler(args, { ...checked, memory_id: args.memory_id as string });
  };
}

export const memoryTools: ToolDefinition[] = [
  {
    definition: toolDefinition('list_memories', {
      type: 'object',
      properties: {
        offset: {
          type: 'number',
          description: describeTool('list_memories.parameters.properties.offset'),
          minimum: 0,
        },
        limit: {
          type: 'number',
          description: describeTool('list_memories.parameters.properties.limit'),
          minimum: 1,
          maximum: 100,
        },
        sort_by: {
          type: 'string',
          enum: ['createdAt', 'lastAccessedAt'],
          description: describeTool('list_memories.parameters.properties.sort_by'),
        },
        include_content: {
          type: 'boolean',
          description: describeTool('list_memories.parameters.properties.include_content'),
        },
      },
      required: [],
    }),
    handler: createListMemoriesHandler('list_memories'),
  },
  {
    definition: toolDefinition('get_memory', {
      type: 'object',
      properties: {
        memory_id: {
          type: 'string',
          description: describeTool('get_memory.parameters.properties.memory_id'),
        },
      },
      required: ['memory_id'],
    }),
    handler: async (args, context: ToolContext) => {
      const { bookId, onAction } = context;
      const parsedArgs = parseToolArgs<{ memory_id: string }>(args);
      if (!bookId) {
        return toolErrorJson('BOOK_ID_REQUIRED', 'aiEntityFeedback.bookRequired');
      }
      const { memory_id } = parsedArgs;

      try {
        if (!memory_id) return memoryIssueJson('ID_REQUIRED', memory_id);
        const memory = await MemoryService.getMemory(bookId, memory_id);
        if (!memory) return memoryIssueJson('NOT_FOUND', memory_id);

        // 报告读取操作
        if (onAction) {
          onAction({
            type: 'read',
            entity: 'memory',
            data: {
              memory_id,
              tool_name: 'get_memory',
            },
          });
        }

        return JSON.stringify({
          success: true,
          memory: {
            id: memory.id,
            content: memory.content,
            summary: memory.summary,
            createdAt: memory.createdAt,
            lastAccessedAt: memory.lastAccessedAt,
          },
        });
      } catch (error) {
        return caughtToolErrorJson(error, 'MEMORY_GET_FAILED', 'aiEntityFeedback.memoryGetFailed');
      }
    },
  },
  {
    definition: toolDefinition('search_memories', {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          description: describeTool('search_memories.parameters.properties.query'),
        },
      },
      required: ['query'],
    }),
    handler: memoryHandler(async (args, { bookId, onAction, language }) => {
      try {
        // 只返回足够相关的记忆（与翻译时注入记忆同一条准入线），必须给查询
        const result = await searchMemories(bookId, args.query, {
          limit: SEARCH_LIMIT,
          language,
          ranked: false,
          emptyQuery: 'reject',
        });
        if (!result.ok) {
          return toolErrorJson('MEMORY_QUERY_REQUIRED', 'aiEntityFeedback.memoryQueryRequired');
        }
        const memories = result.hits.map((hit) => hit.memory);

        if (onAction) {
          onAction({
            type: 'read',
            entity: 'memory',
            data: {
              query: result.query,
              tool_name: 'search_memories',
              found_memory_ids: memories.map((m) => m.id),
            },
          });
        }

        return JSON.stringify({
          success: true,
          memories: memories.map((memory) => ({
            id: memory.id,
            summary: memory.summary,
            content: memory.content,
            createdAt: memory.createdAt,
            lastAccessedAt: memory.lastAccessedAt,
          })),
          count: memories.length,
        });
      } catch (error) {
        return caughtToolErrorJson(
          error,
          'MEMORY_SEARCH_FAILED',
          'aiEntityFeedback.memorySearchFailed',
        );
      }
    }),
  },
  {
    definition: toolDefinition('create_memory', {
      type: 'object',
      properties: {
        content: {
          type: 'string',
          description: describeTool('create_memory.parameters.properties.content'),
        },
        summary: {
          type: 'string',
          description: describeTool('create_memory.parameters.properties.summary'),
        },
      },
      required: ['content', 'summary'],
    }),
    handler: memoryHandler(async (args, { bookId, onAction }) => {
      try {
        const result = await saveMemory(
          bookId,
          { content: args.content, summary: args.summary },
          { mode: 'create' },
        );
        if (!result.ok) return memoryIssueJson(result.reason, undefined);
        const { memory } = result;

        // 报告创建操作
        if (onAction) {
          onAction({
            type: 'create',
            entity: 'memory',
            data: {
              id: memory.id,
              summary: memory.summary,
            },
          });
        }

        return JSON.stringify({
          success: true,
          message: translateText(AGENT_LOCALE, 'aiEntityFeedback.memoryCreated'),
          memory: {
            id: memory.id,
            summary: memory.summary,
            createdAt: memory.createdAt,
          },
        });
      } catch (error) {
        return caughtToolErrorJson(
          error,
          'MEMORY_CREATE_FAILED',
          'aiEntityFeedback.memoryCreateFailed',
        );
      }
    }),
  },
  {
    definition: toolDefinition('update_memory', {
      type: 'object',
      properties: {
        memory_id: {
          type: 'string',
          description: describeTool('update_memory.parameters.properties.memory_id'),
        },
        content: {
          type: 'string',
          description: describeTool('update_memory.parameters.properties.content'),
        },
        summary: {
          type: 'string',
          description: describeTool('update_memory.parameters.properties.summary'),
        },
      },
      required: ['memory_id', 'content', 'summary'],
    }),
    handler: memoryHandler(async (args, { bookId, onAction, memory_id }) => {
      try {
        // 先校验内容与摘要，再按 ID 找到原记忆；previous 用于在 action 中显示
        const result = await saveMemory(
          bookId,
          { id: memory_id, content: args.content, summary: args.summary },
          { mode: 'update' },
        );
        if (!result.ok) return memoryIssueJson(result.reason, memory_id);
        const { memory } = result;

        // 报告更新操作
        if (onAction) {
          onAction({
            type: 'update',
            entity: 'memory',
            data: {
              id: memory_id,
              summary: memory.summary,
            },
            ...(result.previous ? { previousData: result.previous } : {}),
          });
        }

        return JSON.stringify({
          success: true,
          message: translateText(AGENT_LOCALE, 'aiEntityFeedback.memoryUpdated'),
          memory: {
            id: memory.id,
            summary: memory.summary,
            createdAt: memory.createdAt,
            lastAccessedAt: memory.lastAccessedAt,
          },
        });
      } catch (error) {
        return caughtToolErrorJson(
          error,
          'MEMORY_UPDATE_FAILED',
          'aiEntityFeedback.memoryUpdateFailed',
        );
      }
    }),
  },
  {
    definition: toolDefinition('delete_memory', {
      type: 'object',
      properties: {
        memory_id: {
          type: 'string',
          description: describeTool('delete_memory.parameters.properties.memory_id'),
        },
      },
      required: ['memory_id'],
    }),
    handler: memoryHandler(async (args, { bookId, onAction, memory_id }) => {
      try {
        if (!memory_id) return memoryIssueJson('ID_REQUIRED', memory_id);
        // previous 是删之前的记忆，用于在 action 中显示
        const result = await deleteMemory(bookId, memory_id);
        if (!result.ok) return memoryIssueJson(result.reason, memory_id);
        const memory = result.previous;

        // 报告删除操作
        if (onAction) {
          onAction({
            type: 'delete',
            entity: 'memory',
            data: {
              id: memory_id,
              summary: memory.summary,
            },
          });
        }

        return JSON.stringify({
          success: true,
          message: translateText(AGENT_LOCALE, 'aiEntityFeedback.memoryDeleted'),
        });
      } catch (error) {
        return caughtToolErrorJson(
          error,
          'MEMORY_DELETE_FAILED',
          'aiEntityFeedback.memoryDeleteFailed',
        );
      }
    }),
  },
];
