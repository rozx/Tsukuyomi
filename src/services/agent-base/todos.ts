import type { AppLocale } from 'src/models/locale';
import { TodoListService, type TodoItem, type TodoStatus } from 'src/services/todo-list-service';

/**
 * 基底 · 待办：新建、更新、状态翻转、删除与列出，以及「没有进行中的待办时把下一条推进为
 * 进行中」的自动推进。站内的待办工具（create_todo / update_todos / mark_todo_done /
 * mark_todo_working / delete_todo / list_todos）与任务工具里的未完成待办提醒都走这里；
 * 工具只解析参数、上报操作并把这里返回的结果写成说明。
 */

export const TODO_STATUSES: readonly TodoStatus[] = ['pending', 'working', 'done'];

/** 待办的归属：有会话时按会话判断，否则按任务 */
export interface TodoScope {
  taskId?: string | undefined;
  sessionId?: string | undefined;
}

export type TodoFailure =
  /** 新建时内容为空白 */
  | { reason: 'CONTENT_REQUIRED'; text: string }
  /** 没有给待办 ID */
  | { reason: 'ID_REQUIRED' }
  | { reason: 'INVALID_STATUS'; id: string; status: string }
  /** 待办不存在，或不属于当前任务 / 会话 */
  | { reason: 'NOT_FOUND'; id: string }
  /** 待办服务拒绝了这次写入；error 是它抛出的错误，由工具写成说明 */
  | { reason: 'REJECTED'; id?: string; text?: string; error: unknown };

export interface TodoChange {
  /** 改之前的待办 */
  previous: TodoItem;
  updated: TodoItem;
}

/**
 * 当前任务 / 会话里的这条待办。不存在、没有作用域、属于别的会话或任务时都为 undefined，
 * 避免跨会话、跨任务修改或删除待办。
 */
function findTodoInScope(id: string, scope: TodoScope): TodoItem | undefined {
  const todo = TodoListService.getTodoById(id);
  if (!todo) return undefined;
  if (scope.sessionId) return todo.sessionId === scope.sessionId ? todo : undefined;
  if (scope.taskId) return todo.taskId === scope.taskId ? todo : undefined;
  return undefined;
}

/** 作用域内没有进行中的待办时，把下一条待办推进为进行中；不需要推进时为 null */
function advanceNextTodo(scope: TodoScope): TodoItem | null {
  if (!scope.taskId && !scope.sessionId) return null;
  return TodoListService.ensureWorkingTodo(scope.taskId ?? '', scope.sessionId);
}

type ChangeOutcome = ({ ok: true } & TodoChange) | { ok: false; failure: TodoFailure };

/** 确认待办在作用域内，再交给 mutate 写入 */
function changeTodoInScope(
  id: string,
  scope: TodoScope,
  mutate: (id: string) => TodoItem,
): ChangeOutcome {
  const previous = findTodoInScope(id, scope);
  if (!previous) return { ok: false, failure: { reason: 'NOT_FOUND', id } };
  try {
    return { ok: true, previous, updated: mutate(id) };
  } catch (error) {
    return { ok: false, failure: { reason: 'REJECTED', id, error } };
  }
}

export interface TodoCreateResult {
  /** 新建的待办（刚建好时的状态，按给出的先后） */
  created: TodoItem[];
  failures: TodoFailure[];
  /** 自动推进为进行中的待办；没有推进时为 null */
  advanced: TodoItem | null;
}

/**
 * 逐条新建待办，一条失败不影响其余。
 * @param locale 待办记录的界面语言
 */
export function createTodos(
  texts: readonly string[],
  scope: { taskId: string; sessionId?: string | undefined },
  locale: AppLocale,
): TodoCreateResult {
  const created: TodoItem[] = [];
  const failures: TodoFailure[] = [];
  for (const text of texts) {
    if (!text || !text.trim()) {
      failures.push({ reason: 'CONTENT_REQUIRED', text });
      continue;
    }
    try {
      created.push(
        TodoListService.createTodo(text.trim(), scope.taskId, scope.sessionId, {
          uiLocale: locale,
        }),
      );
    } catch (error) {
      failures.push({ reason: 'REJECTED', text, error });
    }
  }
  return { created, failures, advanced: created.length > 0 ? advanceNextTodo(scope) : null };
}

export interface TodoUpdates {
  text?: string | undefined;
  status?: TodoStatus | undefined;
}

function applyUpdates(id: string, updates: TodoUpdates): TodoItem {
  const fields: { text?: string; status?: TodoStatus } = {};
  if (updates.text !== undefined) fields.text = updates.text;
  if (updates.status !== undefined) fields.status = updates.status;
  return TodoListService.updateTodo(id, fields);
}

export type TodoUpdateResult =
  | ({ ok: true; advanced: TodoItem | null } & TodoChange)
  | { ok: false; failure: TodoFailure };

/** 更新一条待办的内容或状态 */
export function updateTodo(id: string, updates: TodoUpdates, scope: TodoScope): TodoUpdateResult {
  const outcome = changeTodoInScope(id, scope, (todoId) => applyUpdates(todoId, updates));
  if (!outcome.ok) return outcome;
  return { ...outcome, advanced: advanceNextTodo(scope) };
}

export interface TodoBatchResult {
  /** 成功的修改，按给出的先后 */
  changes: TodoChange[];
  failures: TodoFailure[];
  /** 自动推进为进行中的待办；没有推进时为 null */
  advanced: TodoItem | null;
}

/** 逐条更新待办，一条失败不影响其余 */
export function updateTodos(
  items: ReadonlyArray<{ id: string } & TodoUpdates>,
  scope: TodoScope,
): TodoBatchResult {
  const changes: TodoChange[] = [];
  const failures: TodoFailure[] = [];
  for (const item of items) {
    if (!item.id) {
      failures.push({ reason: 'ID_REQUIRED' });
      continue;
    }
    if (item.status !== undefined && !TODO_STATUSES.includes(item.status)) {
      failures.push({ reason: 'INVALID_STATUS', id: item.id, status: item.status });
      continue;
    }
    const outcome = changeTodoInScope(item.id, scope, (id) => applyUpdates(id, item));
    if (outcome.ok) changes.push({ previous: outcome.previous, updated: outcome.updated });
    else failures.push(outcome.failure);
  }
  return { changes, failures, advanced: changes.length > 0 ? advanceNextTodo(scope) : null };
}

function transitionTodos(
  ids: readonly string[],
  scope: TodoScope,
  mutate: (id: string) => TodoItem,
  advance: boolean,
): TodoBatchResult {
  const changes: TodoChange[] = [];
  const failures: TodoFailure[] = [];
  for (const id of ids) {
    if (!id) {
      failures.push({ reason: 'ID_REQUIRED' });
      continue;
    }
    const outcome = changeTodoInScope(id, scope, mutate);
    if (outcome.ok) changes.push({ previous: outcome.previous, updated: outcome.updated });
    else failures.push(outcome.failure);
  }
  return {
    changes,
    failures,
    advanced: advance && changes.length > 0 ? advanceNextTodo(scope) : null,
  };
}

/** 把待办标记为完成；完成后没有进行中的待办时，把下一条推进为进行中 */
export function markTodosDone(ids: readonly string[], scope: TodoScope): TodoBatchResult {
  return transitionTodos(ids, scope, (id) => TodoListService.markTodoAsDone(id), true);
}

/** 把待办标记为进行中（不做自动推进） */
export function markTodosWorking(ids: readonly string[], scope: TodoScope): TodoBatchResult {
  return transitionTodos(ids, scope, (id) => TodoListService.markTodoAsWorking(id), false);
}

export type TodoDeleteResult =
  | { ok: true; deleted: TodoItem; advanced: TodoItem | null }
  | { ok: false; failure: TodoFailure };

/** 删除一条待办 */
export function deleteTodo(id: string, scope: TodoScope): TodoDeleteResult {
  const deleted = findTodoInScope(id, scope);
  if (!deleted) return { ok: false, failure: { reason: 'NOT_FOUND', id } };
  try {
    TodoListService.deleteTodo(id);
  } catch (error) {
    return { ok: false, failure: { reason: 'REJECTED', id, error } };
  }
  return { ok: true, deleted, advanced: advanceNextTodo(scope) };
}

export type TodoFilter = 'all' | 'active' | 'completed';

/** 列出当前会话（没有会话时为当前任务）的待办 */
export function listTodos(
  scope: { taskId: string; sessionId?: string | undefined },
  filter: TodoFilter,
): TodoItem[] {
  const todos = scope.sessionId
    ? TodoListService.getTodosBySessionId(scope.sessionId)
    : TodoListService.getTodosByTaskId(scope.taskId);
  if (filter === 'active') return todos.filter((todo) => todo.status !== 'done');
  if (filter === 'completed') return todos.filter((todo) => todo.status === 'done');
  return todos;
}

/** 任务里还没完成的待办（切换阶段、提交译文之后提醒用） */
export function listIncompleteTodos(taskId: string): TodoItem[] {
  return TodoListService.getTodosByTaskId(taskId).filter((todo) => todo.status !== 'done');
}
