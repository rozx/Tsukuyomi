import { AGENT_LOCALE, translateText } from 'src/i18n/translate';
import type { MessageKey } from 'src/i18n/types';
import type { AppLocale, ExecutionLanguages } from 'src/models/locale';
import { LocalizedError, localizedErrorMessage } from 'src/utils/localized-error';
import { describeTool, toolDefinition } from 'src/services/agent-base/tool-descriptions';
import {
  TODO_STATUSES,
  createTodos,
  deleteTodo,
  listTodos,
  markTodosDone,
  markTodosWorking,
  updateTodo,
  updateTodos,
  type TodoBatchResult,
  type TodoFailure,
  type TodoScope,
} from 'src/services/agent-base/todos';
import type { TodoItem, TodoStatus } from 'src/services/todo-list-service';
import type { ToolDefinition } from './types';

/**
 * 待办工具。归属校验、写入与自动推进都在基底（agent-base/todos）；这里只解析参数、
 * 上报操作（供界面与撤销）并把结果写成工具 JSON 与说明。
 */

type CreateTodoAction = {
  type: 'create';
  entity: 'todo';
  data: TodoItem;
};

/**
 * 按 ID 操作单个待办事项工具（delete_todo）共用的 parameters schema：仅 id: string 必填。
 */
const TODO_BY_ID_PARAMETERS = {
  type: 'object' as const,
  properties: {
    id: {
      type: 'string',
      description: describeTool('update_todos.parameters.properties.items.items.properties.id'),
    },
  },
  required: ['id'],
};

/**
 * 状态翻转工具（mark_todo_done / mark_todo_working）的 parameters schema。
 * 支持 id 单条或 ids 批量 —— 批量可以把一个阶段的打卡压缩成一次工具调用。
 */
const TODO_STATUS_PARAMETERS = {
  type: 'object' as const,
  properties: {
    id: {
      type: 'string',
      description: describeTool('mark_todo_done.parameters.properties.id'),
    },
    ids: {
      type: 'array' as const,
      items: { type: 'string' },
      description: describeTool('mark_todo_done.parameters.properties.ids'),
    },
  },
};

function dispatchTodoCreated(
  todo: TodoItem,
  onAction: ((action: CreateTodoAction) => void) | undefined,
): void {
  if (!onAction) return;
  onAction({ type: 'create', entity: 'todo', data: todo });
}

type UpdateTodoAction = {
  type: 'update';
  entity: 'todo';
  data: TodoItem;
  previousData?: TodoItem;
};

type TodoAction = CreateTodoAction | UpdateTodoAction;

function dispatchTodoUpdated(
  previous: TodoItem | undefined,
  updated: TodoItem,
  onAction: ((action: UpdateTodoAction) => void) | undefined,
): void {
  if (!onAction) return;
  onAction({
    type: 'update',
    entity: 'todo',
    data: updated,
    ...(previous ? { previousData: previous } : {}),
  });
}

/** 上报自动推进：被推进的待办此前是 pending */
function dispatchTodoAdvanced(
  promoted: TodoItem | null,
  onAction: ((action: UpdateTodoAction) => void) | undefined,
): void {
  if (promoted) dispatchTodoUpdated({ ...promoted, status: 'pending' }, promoted, onAction);
}

/** 基底报回的失败写成工具抛出的错误：错误码沿用原有写法，待办服务拒绝的原样抛出 */
function todoFailureError(failure: TodoFailure): unknown {
  switch (failure.reason) {
    case 'REJECTED':
      return failure.error;
    case 'NOT_FOUND':
      return new LocalizedError('TODO_NOT_FOUND', 'aiTodoFeedback.missing', { id: failure.id });
    case 'CONTENT_REQUIRED':
      return new LocalizedError('TODO_CONTENT_REQUIRED', 'aiTodoFeedback.contentRequired', {});
    case 'ID_REQUIRED':
      return new LocalizedError('TODO_ID_REQUIRED', 'aiTodoFeedback.idRequired', {});
    case 'INVALID_STATUS':
      return new LocalizedError('TODO_STATUS_INVALID', 'aiTodoFeedback.invalidStatus', {
        status: failure.status,
        valid: TODO_STATUSES.join(', '),
      });
  }
}

function failureDetail(failure: TodoFailure): string {
  return localizedErrorMessage(
    todoFailureError(failure),
    AGENT_LOCALE,
    'aiTodoFeedback.unknownError',
  );
}

/**
 * 生成响应体里的 autoAdvanced 字段（仅取首行文本，working 待办正文可能很长）。
 */
function autoAdvancedField(promoted: TodoItem | null): Record<string, unknown> {
  if (!promoted) return {};
  return {
    autoAdvanced: {
      id: promoted.id,
      text: promoted.text.split('\n')[0],
      status: promoted.status,
    },
  };
}

/** 发生自动推进时在说明里带上一句 */
function withAdvanceNote(message: string, promoted: TodoItem | null): string {
  return promoted ? translateText(AGENT_LOCALE, 'aiTodoFeedback.advanced', { message }) : message;
}

/** 「N 条失败」的补充说明；没有失败时为空 */
function failedCountNote(errors: readonly string[]): string {
  return errors.length
    ? translateText(AGENT_LOCALE, 'aiTodoFeedback.failedCount', { count: errors.length })
    : '';
}

/**
 * 批量待办操作（创建 / 更新 / 状态翻转）共用的成功响应格式：
 * 逐项处理、部分失败不中断，最后统一回报成功项与错误列表。
 * 发生自动推进时附带 autoAdvanced 字段并在消息中说明。
 */
function buildBatchTodoResponse(
  message: string,
  todos: TodoItem[],
  errors: string[],
  autoAdvanced: TodoItem | null,
): string {
  return JSON.stringify({
    success: true,
    message: withAdvanceNote(message, autoAdvanced),
    todos: todos.map((todo) => ({ id: todo.id, text: todo.text, status: todo.status })),
    count: todos.length,
    ...(errors.length > 0 ? { errors } : {}),
    ...autoAdvancedField(autoAdvanced),
  });
}

/** 单条待办操作（创建 / 更新 / 删除）的成功响应 */
function buildSingleTodoResponse(
  messageKey: MessageKey,
  todo: Record<string, unknown>,
  promoted: TodoItem | null,
): string {
  return JSON.stringify({
    success: true,
    message: withAdvanceNote(translateText(AGENT_LOCALE, messageKey), promoted),
    todo,
    ...autoAdvancedField(promoted),
  });
}

/** 报告里用推进之后的状态：被推进的那条换成推进后的待办 */
function reportedTodos(todos: TodoItem[], promoted: TodoItem | null): TodoItem[] {
  return promoted ? todos.map((todo) => (todo.id === promoted.id ? promoted : todo)) : todos;
}

function createBatchTodos(
  items: string[],
  taskId: string,
  sessionId: string | undefined,
  onAction: ((action: TodoAction) => void) | undefined,
  todoLocale: AppLocale,
): string {
  const { created, failures, advanced } = createTodos(items, { taskId, sessionId }, todoLocale);
  const errors = failures.map((failure) =>
    failure.reason === 'REJECTED'
      ? translateText(AGENT_LOCALE, 'aiTodoFeedback.createItemFailed', {
          text: (failure.text ?? '').slice(0, 20),
          detail: failureDetail(failure),
        })
      : translateText(AGENT_LOCALE, 'aiTodoFeedback.contentRequired'),
  );
  if (created.length === 0) {
    throw new LocalizedError('TODO_BATCH_CREATE_FAILED', 'aiTodoFeedback.batchCreateFailed', {
      details: errors.join('; '),
    });
  }
  for (const todo of created) dispatchTodoCreated(todo, onAction);
  dispatchTodoAdvanced(advanced, onAction);

  return buildBatchTodoResponse(
    translateText(AGENT_LOCALE, 'aiTodoFeedback.batchCreated', {
      count: created.length,
      failed: failedCountNote(errors),
    }),
    reportedTodos(created, advanced),
    errors,
    advanced,
  );
}

function createSingleTodo(
  text: string,
  taskId: string,
  sessionId: string | undefined,
  onAction: ((action: TodoAction) => void) | undefined,
  todoLocale: AppLocale,
): string {
  const { created, failures, advanced } = createTodos([text], { taskId, sessionId }, todoLocale);
  const todo = created[0];
  if (!todo) throw todoFailureError(failures[0]!);
  dispatchTodoCreated(todo, onAction);
  dispatchTodoAdvanced(advanced, onAction);
  const reported = reportedTodos([todo], advanced)[0]!;
  return buildSingleTodoResponse(
    'aiTodoFeedback.created',
    { id: reported.id, text: reported.text, status: reported.status },
    advanced,
  );
}

/** 上报一批修改与随后的自动推进 */
function dispatchBatchChanges(
  result: TodoBatchResult,
  onAction: ((action: UpdateTodoAction) => void) | undefined,
): void {
  for (const change of result.changes) {
    dispatchTodoUpdated(change.previous, change.updated, onAction);
  }
  dispatchTodoAdvanced(result.advanced, onAction);
}

/**
 * 生成 mark_todo_done / mark_todo_working 的 handler：
 * 两者只差基底的翻转函数与提示文案，其余参数解析逻辑完全一致。
 * 支持 id 单条或 ids 批量；完成后的自动推进由基底的 markTodosDone 负责。
 */
function createTodoStatusHandler(
  transition: (ids: readonly string[], scope: TodoScope) => TodoBatchResult,
  successMessage: MessageKey,
) {
  return (
    args: Record<string, unknown>,
    ctx: {
      onAction?: (action: UpdateTodoAction) => void;
      taskId?: string;
      sessionId?: string;
      languages?: ExecutionLanguages;
    },
  ) => {
    const { id, ids } = args as { id?: string; ids?: string[] };
    const targetIds = ids?.length ? ids : id ? [id] : [];
    if (targetIds.length === 0) {
      throw new LocalizedError('TODO_ARGUMENTS_REQUIRED', 'aiTodoFeedback.idOrIds', {});
    }
    const message = translateText(AGENT_LOCALE, successMessage);
    const result = transition(targetIds, { taskId: ctx.taskId, sessionId: ctx.sessionId });
    const errors = result.failures.map((failure) =>
      failure.reason === 'ID_REQUIRED'
        ? translateText(AGENT_LOCALE, 'aiTodoFeedback.idRequired')
        : `${('id' in failure ? failure.id : undefined) ?? ''}: ${failureDetail(failure)}`,
    );
    if (result.changes.length === 0) {
      throw new LocalizedError('TODO_TRANSITION_FAILED', 'aiTodoFeedback.transitionFailed', {
        message,
        details: errors.join('; '),
      });
    }
    dispatchBatchChanges(result, ctx.onAction);

    return buildBatchTodoResponse(
      translateText(AGENT_LOCALE, 'aiTodoFeedback.statusCount', {
        message,
        count: result.changes.length,
        failed: failedCountNote(errors),
      }),
      result.changes.map((change) => change.updated),
      errors,
      result.advanced,
    );
  };
}

/** 批量更新里一条失败的说明 */
function describeUpdateFailure(failure: TodoFailure): string {
  switch (failure.reason) {
    case 'ID_REQUIRED':
      return translateText(AGENT_LOCALE, 'aiTodoFeedback.idRequired');
    case 'INVALID_STATUS':
      return translateText(AGENT_LOCALE, 'aiTodoFeedback.itemInvalidStatus', {
        id: failure.id,
        status: failure.status,
        valid: TODO_STATUSES.join(', '),
      });
    default:
      return translateText(AGENT_LOCALE, 'aiTodoFeedback.updateItemFailed', {
        id: ('id' in failure ? failure.id : undefined) ?? '',
        detail: failureDetail(failure),
      });
  }
}

function updateBatchTodos(
  items: Array<{ id: string; text?: string; status?: TodoStatus }>,
  onAction: ((action: UpdateTodoAction) => void) | undefined,
  scope: TodoScope,
): string {
  const result = updateTodos(items, scope);
  const errors = result.failures.map(describeUpdateFailure);
  if (result.changes.length === 0) {
    throw new LocalizedError('TODO_BATCH_UPDATE_FAILED', 'aiTodoFeedback.batchUpdateFailed', {
      details: errors.join('; '),
    });
  }
  dispatchBatchChanges(result, onAction);
  return buildBatchTodoResponse(
    translateText(AGENT_LOCALE, 'aiTodoFeedback.batchUpdated', {
      count: result.changes.length,
      failed: failedCountNote(errors),
    }),
    reportedTodos(
      result.changes.map((change) => change.updated),
      result.advanced,
    ),
    errors,
    result.advanced,
  );
}

function updateOneTodo(
  id: string,
  text: string | undefined,
  status: TodoStatus | undefined,
  onAction: ((action: UpdateTodoAction) => void) | undefined,
  scope: TodoScope,
): string {
  const result = updateTodo(id, { text, status }, scope);
  if (!result.ok) throw todoFailureError(result.failure);
  dispatchTodoUpdated(result.previous, result.updated, onAction);
  dispatchTodoAdvanced(result.advanced, onAction);
  const reported = reportedTodos([result.updated], result.advanced)[0]!;
  return buildSingleTodoResponse(
    'aiTodoFeedback.updated',
    { id: reported.id, text: reported.text, status: reported.status },
    result.advanced,
  );
}

export const todoListTools: ToolDefinition[] = [
  {
    definition: toolDefinition('create_todo', {
      type: 'object',
      properties: {
        text: {
          type: 'string',
          description: describeTool('create_todo.parameters.properties.text'),
        },
        items: {
          type: 'array',
          items: {
            type: 'string',
          },
          description: describeTool('create_todo.parameters.properties.items'),
        },
      },
    }),
    handler: (args, { onAction, taskId, sessionId, languages }) => {
      const { text, items } = args as {
        text?: string;
        items?: string[];
      };
      if (!taskId) {
        throw new LocalizedError('TODO_CONTEXT_REQUIRED', 'aiTodoFeedback.contextRequired', {});
      }

      // 待办记录界面语言；返回给模型的说明固定简中
      const todoLocale = languages?.uiLocale ?? 'zh-CN';
      if (items && Array.isArray(items) && items.length > 0) {
        return createBatchTodos(items, taskId, sessionId, onAction as never, todoLocale);
      }
      if (text !== undefined && text !== null) {
        return createSingleTodo(text, taskId, sessionId, onAction as never, todoLocale);
      }
      throw new LocalizedError('TODO_ARGUMENTS_REQUIRED', 'aiTodoFeedback.textOrItems', {});
    },
  },
  {
    definition: toolDefinition('update_todos', {
      type: 'object',
      properties: {
        id: {
          type: 'string',
          description: describeTool('update_todos.parameters.properties.id'),
        },
        text: {
          type: 'string',
          description: describeTool('update_todos.parameters.properties.text'),
        },
        status: {
          type: 'string',
          enum: ['pending', 'working', 'done'],
          description: describeTool('update_todos.parameters.properties.status'),
        },
        items: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              id: {
                type: 'string',
                description: describeTool(
                  'update_todos.parameters.properties.items.items.properties.id',
                ),
              },
              text: {
                type: 'string',
                description: describeTool(
                  'update_todos.parameters.properties.items.items.properties.text',
                ),
              },
              status: {
                type: 'string',
                enum: ['pending', 'working', 'done'],
                description: describeTool(
                  'update_todos.parameters.properties.items.items.properties.status',
                ),
              },
            },
            required: ['id'],
          },
          description: describeTool('update_todos.parameters.properties.items'),
        },
      },
    }),
    handler: (args, { onAction, taskId, sessionId, languages }) => {
      const { id, text, status, items } = args as {
        id?: string;
        text?: string;
        status?: TodoStatus;
        items?: Array<{ id: string; text?: string; status?: TodoStatus }>;
      };
      const advanceScope: TodoScope = { taskId, sessionId };
      if (items && Array.isArray(items) && items.length > 0) {
        return updateBatchTodos(items, onAction as never, advanceScope);
      }
      if (id) {
        return updateOneTodo(id, text, status, onAction as never, advanceScope);
      }
      throw new LocalizedError('TODO_ARGUMENTS_REQUIRED', 'aiTodoFeedback.idOrItems', {});
    },
  },
  {
    definition: toolDefinition('mark_todo_done', TODO_STATUS_PARAMETERS),
    handler: createTodoStatusHandler(markTodosDone, 'aiTodoFeedback.done'),
  },
  {
    definition: toolDefinition('mark_todo_working', TODO_STATUS_PARAMETERS),
    handler: createTodoStatusHandler(markTodosWorking, 'aiTodoFeedback.working'),
  },
  {
    definition: toolDefinition('delete_todo', TODO_BY_ID_PARAMETERS),
    handler: (args, { onAction, taskId, sessionId, languages }) => {
      const { id } = args as {
        id: string;
      };
      if (!id) {
        throw new LocalizedError('TODO_ID_REQUIRED', 'aiTodoFeedback.idRequired', {});
      }

      const result = deleteTodo(id, { taskId, sessionId });
      if (!result.ok) throw todoFailureError(result.failure);
      const todo = result.deleted;

      // 通过 onAction 回调传递操作信息（不需要 toast）
      if (onAction) {
        onAction({
          type: 'delete',
          entity: 'todo',
          data: todo,
        });
      }
      dispatchTodoAdvanced(result.advanced, onAction as never);

      return buildSingleTodoResponse(
        'aiTodoFeedback.deleted',
        { id: todo.id, text: todo.text },
        result.advanced,
      );
    },
  },
  {
    definition: toolDefinition('list_todos', {
      type: 'object',
      properties: {
        filter: {
          type: 'string',
          enum: ['all', 'active', 'completed'],
          description: describeTool('list_todos.parameters.properties.filter'),
        },
      },
    }),
    handler: (args, { taskId, sessionId, languages }) => {
      const { filter = 'all' } = args as {
        filter?: 'all' | 'active' | 'completed';
      };

      if (!taskId) {
        throw new LocalizedError('TODO_CONTEXT_REQUIRED', 'aiTodoFeedback.listContextRequired', {});
      }

      // taskId 和 sessionId 由服务层自动提供
      // 对于助手聊天，优先使用 sessionId 过滤待办事项；否则使用 taskId
      const todos = listTodos({ taskId, sessionId }, filter);

      return JSON.stringify({
        success: true,
        todos: todos.map((todo) => ({
          id: todo.id,
          text: todo.text,
          status: todo.status,
          createdAt: todo.createdAt,
          updatedAt: todo.updatedAt,
        })),
        count: todos.length,
      });
    },
  },
];
