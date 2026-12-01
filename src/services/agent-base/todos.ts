import type { AppLocale } from 'src/models/locale';
import { TodoListService, type TodoItem, type TodoStatus } from 'src/services/todo-list-service';

/**
 * 基底 · 待办：新建、更新、状态翻转、删除与列出，以及「没有进行中的待办时把下一条推进为
 * 进行中」的自动推进。规则只有这一份（todoOperations），待办放在哪里由各 Agent 给出：
 * 站内的待办按任务 / 会话存在待办服务里（下面按作用域调用的函数），导入 Agent 的待办存在
 * 导入任务上。工具只解析参数、上报操作并把这里返回的结果写成说明。
 */

export const TODO_STATUSES: readonly TodoStatus[] = ['pending', 'working', 'done'];

/** 基底用到的待办字段；各处的待办记录可以带更多字段 */
export interface TodoEntry {
  id: string;
  text: string;
  status: TodoStatus;
}

export interface TodoUpdates {
  text?: string | undefined;
  status?: TodoStatus | undefined;
}

/**
 * 待办放在哪里。存储只负责读写：记录按新建先后排列，ID、时间与归属由存储决定；改写时换成
 * 新的记录，不改动之前返回过的记录；写不进去时抛出错误。
 */
export interface TodoStorage<T extends TodoEntry> {
  /** 归属范围内的全部待办，按新建先后 */
  list(): readonly T[];
  /** 新建一条待办（状态为 pending） */
  add(text: string): T;
  /** 改写一条待办的内容或状态，返回改后的待办 */
  patch(id: string, fields: { text?: string; status?: TodoStatus }): T;
  remove(id: string): void;
}

/** 两边规则确实不同的地方 */
export interface TodoRules {
  /** 已完成的待办能否再标记为进行中；默认不能 */
  reopenDone?: boolean;
}

export type TodoFailure =
  /** 内容为空白；更新时带上待办 ID */
  | { reason: 'CONTENT_REQUIRED'; text: string; id?: string }
  /** 没有给待办 ID */
  | { reason: 'ID_REQUIRED' }
  | { reason: 'INVALID_STATUS'; id: string; status: string }
  /** 待办不存在，或不在这份存储的归属范围内 */
  | { reason: 'NOT_FOUND'; id: string }
  /** 待办已完成，不能再标记为进行中 */
  | { reason: 'ALREADY_DONE'; id: string }
  /** 存储拒绝了这次写入；error 是它抛出的错误，由工具写成说明 */
  | { reason: 'REJECTED'; id?: string; text?: string; error: unknown };

export interface TodoChange<T extends TodoEntry = TodoItem> {
  /** 改之前的待办 */
  previous: T;
  updated: T;
}

export interface TodoCreateResult<T extends TodoEntry = TodoItem> {
  /** 新建的待办（刚建好时的状态，按给出的先后） */
  created: T[];
  failures: TodoFailure[];
  /** 自动推进为进行中的待办；没有推进时为 null */
  advanced: T | null;
}

export type TodoUpdateResult<T extends TodoEntry = TodoItem> =
  | ({ ok: true; advanced: T | null } & TodoChange<T>)
  | { ok: false; failure: TodoFailure };

export interface TodoBatchResult<T extends TodoEntry = TodoItem> {
  /** 成功的修改，按给出的先后 */
  changes: TodoChange<T>[];
  failures: TodoFailure[];
  /** 自动推进为进行中的待办；没有推进时为 null */
  advanced: T | null;
}

export type TodoDeleteResult<T extends TodoEntry = TodoItem> =
  | { ok: true; deleted: T; advanced: T | null }
  | { ok: false; failure: TodoFailure };

export type TodoFilter = 'all' | 'active' | 'completed';

type ChangeOutcome<T extends TodoEntry> =
  | ({ ok: true } & TodoChange<T>)
  | { ok: false; failure: TodoFailure };

/**
 * 待办的全部规则，作用在给定的存储上：内容不能为空白、状态怎么翻转、什么时候自动推进、
 * 每个操作报回什么。一条失败不影响其余，失败按给出的先后记在 failures 里。
 */
export function todoOperations<T extends TodoEntry>(
  storage: TodoStorage<T>,
  rules: TodoRules = {},
) {
  /** 没有进行中的待办时，把按先后第一条 pending 的待办推进为进行中；不需要推进时为 null */
  function advance(): T | null {
    const todos = storage.list();
    if (todos.some((todo) => todo.status === 'working')) return null;
    const next = todos.find((todo) => todo.status === 'pending');
    return next ? storage.patch(next.id, { status: 'working' }) : null;
  }

  /** 找到待办，由 check 把关，再写入 */
  function change(
    id: string,
    updates: TodoUpdates,
    check?: (previous: T) => TodoFailure | null,
  ): ChangeOutcome<T> {
    const previous = storage.list().find((todo) => todo.id === id);
    if (!previous) return { ok: false, failure: { reason: 'NOT_FOUND', id } };
    if (updates.text !== undefined && !updates.text.trim()) {
      return { ok: false, failure: { reason: 'CONTENT_REQUIRED', id, text: updates.text } };
    }
    const rejected = check?.(previous);
    if (rejected) return { ok: false, failure: rejected };
    const fields: { text?: string; status?: TodoStatus } = {};
    if (updates.text !== undefined) fields.text = updates.text.trim();
    if (updates.status !== undefined) fields.status = updates.status;
    try {
      return { ok: true, previous, updated: storage.patch(id, fields) };
    } catch (error) {
      return { ok: false, failure: { reason: 'REJECTED', id, error } };
    }
  }

  function transition(
    ids: readonly string[],
    status: TodoStatus,
    advanceAfter: boolean,
    check?: (previous: T) => TodoFailure | null,
  ): TodoBatchResult<T> {
    const changes: TodoChange<T>[] = [];
    const failures: TodoFailure[] = [];
    for (const id of ids) {
      if (!id) {
        failures.push({ reason: 'ID_REQUIRED' });
        continue;
      }
      const outcome = change(id, { status }, check);
      if (outcome.ok) changes.push({ previous: outcome.previous, updated: outcome.updated });
      else failures.push(outcome.failure);
    }
    return { changes, failures, advanced: advanceAfter && changes.length > 0 ? advance() : null };
  }

  return {
    /** 逐条新建待办；建成至少一条时做自动推进 */
    create(texts: readonly string[]): TodoCreateResult<T> {
      const created: T[] = [];
      const failures: TodoFailure[] = [];
      for (const text of texts) {
        if (!text || !text.trim()) {
          failures.push({ reason: 'CONTENT_REQUIRED', text });
          continue;
        }
        try {
          created.push(storage.add(text.trim()));
        } catch (error) {
          failures.push({ reason: 'REJECTED', text, error });
        }
      }
      return { created, failures, advanced: created.length > 0 ? advance() : null };
    },

    /** 更新一条待办的内容或状态，随后做自动推进 */
    update(id: string, updates: TodoUpdates): TodoUpdateResult<T> {
      const outcome = change(id, updates);
      if (!outcome.ok) return outcome;
      return { ...outcome, advanced: advance() };
    },

    /** 逐条更新待办；有成功的才做自动推进 */
    updateAll(items: ReadonlyArray<{ id: string } & TodoUpdates>): TodoBatchResult<T> {
      const changes: TodoChange<T>[] = [];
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
        const outcome = change(item.id, item);
        if (outcome.ok) changes.push({ previous: outcome.previous, updated: outcome.updated });
        else failures.push(outcome.failure);
      }
      return { changes, failures, advanced: changes.length > 0 ? advance() : null };
    },

    /** 把待办标记为完成；完成后没有进行中的待办时，把下一条推进为进行中 */
    markDone(ids: readonly string[]): TodoBatchResult<T> {
      return transition(ids, 'done', true);
    },

    /** 把待办标记为进行中（不做自动推进） */
    markWorking(ids: readonly string[]): TodoBatchResult<T> {
      return transition(ids, 'working', false, (previous) =>
        previous.status === 'done' && !rules.reopenDone
          ? { reason: 'ALREADY_DONE', id: previous.id }
          : null,
      );
    },

    /** 删除一条待办，随后做自动推进 */
    remove(id: string): TodoDeleteResult<T> {
      const deleted = storage.list().find((todo) => todo.id === id);
      if (!deleted) return { ok: false, failure: { reason: 'NOT_FOUND', id } };
      try {
        storage.remove(id);
      } catch (error) {
        return { ok: false, failure: { reason: 'REJECTED', id, error } };
      }
      return { ok: true, deleted, advanced: advance() };
    },

    list(filter: TodoFilter): T[] {
      const todos = storage.list();
      if (filter === 'active') return todos.filter((todo) => todo.status !== 'done');
      if (filter === 'completed') return todos.filter((todo) => todo.status === 'done');
      return [...todos];
    },
  };
}

/** 报告推进之后的状态：被推进的那条换成推进后的待办 */
export function afterAdvance<T extends TodoEntry>(todos: readonly T[], advanced: T | null): T[] {
  return todos.map((todo) => (advanced && todo.id === advanced.id ? advanced : todo));
}

/** 待办的归属：有会话时按会话判断，否则按任务 */
export interface TodoScope {
  taskId?: string | undefined;
  sessionId?: string | undefined;
}

/**
 * 站内的待办存储：待办服务里属于这个会话（没有会话时为这个任务）的待办。没有作用域时
 * 什么也找不到，避免跨会话、跨任务修改或删除待办。
 * @param locale 新建的待办记录的界面语言
 */
function scopedTodos(scope: TodoScope, locale?: AppLocale): TodoStorage<TodoItem> {
  return {
    list: () => {
      if (scope.sessionId) return TodoListService.getTodosBySessionId(scope.sessionId);
      return scope.taskId ? TodoListService.getTodosByTaskId(scope.taskId) : [];
    },
    add: (text) =>
      TodoListService.createTodo(
        text,
        scope.taskId ?? '',
        scope.sessionId,
        locale ? { uiLocale: locale } : {},
      ),
    patch: (id, fields) => TodoListService.updateTodo(id, fields),
    remove: (id) => TodoListService.deleteTodo(id),
  };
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
  return todoOperations(scopedTodos(scope, locale)).create(texts);
}

/** 更新一条待办的内容或状态 */
export function updateTodo(id: string, updates: TodoUpdates, scope: TodoScope): TodoUpdateResult {
  return todoOperations(scopedTodos(scope)).update(id, updates);
}

/** 逐条更新待办，一条失败不影响其余 */
export function updateTodos(
  items: ReadonlyArray<{ id: string } & TodoUpdates>,
  scope: TodoScope,
): TodoBatchResult {
  return todoOperations(scopedTodos(scope)).updateAll(items);
}

/** 把待办标记为完成；完成后没有进行中的待办时，把下一条推进为进行中 */
export function markTodosDone(ids: readonly string[], scope: TodoScope): TodoBatchResult {
  return todoOperations(scopedTodos(scope)).markDone(ids);
}

/** 把待办标记为进行中（不做自动推进）；已完成的待办不能再标记为进行中 */
export function markTodosWorking(ids: readonly string[], scope: TodoScope): TodoBatchResult {
  return todoOperations(scopedTodos(scope)).markWorking(ids);
}

/** 删除一条待办 */
export function deleteTodo(id: string, scope: TodoScope): TodoDeleteResult {
  return todoOperations(scopedTodos(scope)).remove(id);
}

/** 列出当前会话（没有会话时为当前任务）的待办 */
export function listTodos(
  scope: { taskId: string; sessionId?: string | undefined },
  filter: TodoFilter,
): TodoItem[] {
  return todoOperations(scopedTodos(scope)).list(filter);
}

/** 任务里还没完成的待办（切换阶段、提交译文之后提醒用） */
export function listIncompleteTodos(taskId: string): TodoItem[] {
  return TodoListService.getTodosByTaskId(taskId).filter((todo) => todo.status !== 'done');
}
