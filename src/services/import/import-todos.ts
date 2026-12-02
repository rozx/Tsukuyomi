import { importError } from './import-error';
import type { ImportTask, ImportTodo } from 'src/models/import';
import {
  afterAdvance,
  todoOperations,
  type TodoFailure,
  type TodoStorage,
  type TodoUpdates,
} from 'src/services/agent-base/tasks/todos';
import { readTrimmedString } from 'src/services/agent-base/tooling/tool-args';

/**
 * 导入任务的待办：工具名与参数沿用普通助手（create_todo / update_todos / mark_todo_done /
 * mark_todo_working / delete_todo / list_todos），规则用基底的同一份（agent-base/tasks/todos），
 * 数据只保存在当前导入任务中。这里只解析参数、给出存储、把结果写成导入工具的回执与错误。
 */
export const IMPORT_TODO_TOOLS = [
  'create_todo',
  'update_todos',
  'mark_todo_done',
  'mark_todo_working',
  'delete_todo',
  'list_todos',
] as const;

/** 一份待办列表上的存储；整次调用成功后才把列表写回导入任务 */
function listStorage(initial: readonly ImportTodo[]) {
  let todos = [...initial];
  const storage: TodoStorage<ImportTodo> = {
    list: () => todos,
    add: (text) => {
      const now = Date.now();
      const todo: ImportTodo = {
        id: crypto.randomUUID().slice(0, 8),
        text,
        status: 'pending',
        createdAt: now,
        updatedAt: now,
      };
      todos = [...todos, todo];
      return todo;
    },
    patch: (id, fields) => {
      // 调用方（基底的待办规则）都是先找到再改；真找不到时与内置待办的存储一样明确失败
      const current = todos.find((todo) => todo.id === id);
      if (!current) throw new Error('TODO_NOT_FOUND');
      const patched = { ...current, ...fields, updatedAt: Date.now() };
      todos = todos.map((todo) => (todo.id === id ? patched : todo));
      return patched;
    },
    remove: (id) => {
      todos = todos.filter((todo) => todo.id !== id);
    },
  };
  return { storage, todos: () => todos };
}

function view(todo: ImportTodo) {
  return { id: todo.id, text: todo.text, status: todo.status };
}

function contentRequired(): Error {
  return importError('INVALID_ARGUMENTS', 'invalidArgumentsTodoContentMustBeNonempty', {});
}

/** 基底报回的失败写成导入工具的错误 */
function todoError(failure: TodoFailure): unknown {
  switch (failure.reason) {
    case 'CONTENT_REQUIRED':
      return contentRequired();
    case 'INVALID_STATUS':
      return importError('INVALID_ARGUMENTS', 'argumentEnum', { path: 'status' });
    case 'REJECTED':
      return failure.error;
    // 导入里已完成的待办可以重新打开，ALREADY_DONE 不会出现
    case 'ID_REQUIRED':
    case 'NOT_FOUND':
    case 'ALREADY_DONE':
      return importError('TODO_NOT_FOUND', 'todoNotFoundTheTodoDoesNotExistDetail', {
        value1: 'id' in failure ? failure.id : '',
      });
  }
}

/** 导入的待办工具整次成功或整次失败：有一条不合规就报它的错误 */
function allOrNothing<R extends { failures: TodoFailure[] }>(result: R): R {
  const [failure] = result.failures;
  if (failure) throw todoError(failure);
  return result;
}

function targetIds(args: Record<string, unknown>): string[] {
  const ids = Array.isArray(args.ids) ? [...(args.ids as string[])] : [];
  if (typeof args.id === 'string') ids.push(args.id);
  if (!ids.length) throw importError('INVALID_ARGUMENTS', 'invalidArgumentsProvideIdOrIds', {});
  return ids;
}

/** 在导入任务的写事务内执行一项待办工具，返回工具结果。 */
export function applyImportTodoTool(
  task: ImportTask,
  name: string,
  args: Record<string, unknown>,
): Record<string, unknown> {
  const { storage, todos } = listStorage(task.todos);
  // 与普通助手不同：已完成的待办可以重新标记为进行中
  const operations = todoOperations(storage, { reopenDone: true });
  const commit = <R extends Record<string, unknown>>(result: R): R => {
    task.todos = todos();
    return result;
  };
  switch (name) {
    case 'create_todo': {
      const texts = Array.isArray(args.items) && args.items.length ? args.items : [args.text];
      const { created, advanced } = allOrNothing(operations.create(texts as string[]));
      return commit({ success: true, todos: afterAdvance(created, advanced).map(view) });
    }
    case 'update_todos': {
      if (!Array.isArray(args.items) && typeof args.id !== 'string')
        throw importError('INVALID_ARGUMENTS', 'invalidArgumentsProvideIdOrItems', {});
      const items = (Array.isArray(args.items) ? args.items : [args]) as Array<
        { id: string } & TodoUpdates
      >;
      const { changes } = allOrNothing(operations.updateAll(items));
      // 报回各条改完时的状态；随后的自动推进不计入
      return commit({ success: true, todos: changes.map((change) => view(change.updated)) });
    }
    case 'mark_todo_done':
    case 'mark_todo_working': {
      const ids = targetIds(args);
      const { changes, advanced } = allOrNothing(
        name === 'mark_todo_done' ? operations.markDone(ids) : operations.markWorking(ids),
      );
      return commit({
        success: true,
        todos: changes.map((change) => view(change.updated)),
        ...(advanced ? { autoAdvanced: view(advanced) } : {}),
      });
    }
    case 'delete_todo': {
      const id = readTrimmedString(args.id);
      if (!id) throw contentRequired();
      const result = operations.remove(id);
      if (!result.ok) throw todoError(result.failure);
      return commit({ success: true, todo: view(result.deleted) });
    }
    default: {
      const filter = args.filter === 'active' || args.filter === 'completed' ? args.filter : 'all';
      const listed = operations.list(filter);
      return { success: true, todos: listed.map(view), count: listed.length };
    }
  }
}
