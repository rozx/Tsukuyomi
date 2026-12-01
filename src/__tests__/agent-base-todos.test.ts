import './setup';
import { beforeEach, describe, expect, it } from 'vitest';
import {
  createTodos,
  deleteTodo,
  listIncompleteTodos,
  listTodos,
  markTodosDone,
  markTodosWorking,
  updateTodo,
  updateTodos,
} from 'src/services/agent-base/todos';
import { TodoListService } from 'src/services/todo-list-service';
import { LocalizedError } from 'src/utils/localized-error';

describe('基底 · 待办（站内待办工具的逻辑）', () => {
  const scope = { taskId: 'task-1' };

  beforeEach(() => {
    TodoListService.clearAllTodos();
  });

  describe('createTodos', () => {
    it('逐条新建并记录界面语言；没有进行中的待办时把第一条推进为进行中', () => {
      const result = createTodos([' 一 ', '二'], scope, 'en-US');
      expect(result.created.map((todo) => [todo.text, todo.status, todo.uiLocale])).toEqual([
        ['一', 'pending', 'en-US'],
        ['二', 'pending', 'en-US'],
      ]);
      expect(result.failures).toEqual([]);
      expect(result.advanced?.id).toBe(result.created[0]?.id);
      expect(result.advanced?.status).toBe('working');
      expect(TodoListService.getTodosByTaskId('task-1').map((todo) => todo.status)).toEqual([
        'working',
        'pending',
      ]);
    });

    it('空白内容记为 CONTENT_REQUIRED，其余照常新建', () => {
      const result = createTodos(['', '有内容', '   '], scope, 'zh-CN');
      expect(result.created.map((todo) => todo.text)).toEqual(['有内容']);
      expect(result.failures).toEqual([
        { reason: 'CONTENT_REQUIRED', text: '' },
        { reason: 'CONTENT_REQUIRED', text: '   ' },
      ]);
    });

    it('一条也没建成时不做推进', () => {
      TodoListService.createTodo('已有', 'task-1');
      const result = createTodos([''], scope, 'zh-CN');
      expect(result.created).toEqual([]);
      expect(result.advanced).toBeNull();
      expect(TodoListService.getTodosByTaskId('task-1')[0]?.status).toBe('pending');
    });

    it('待办服务拒绝时带回原错误', () => {
      const result = createTodos(['内容'], { taskId: '  ' }, 'zh-CN');
      expect(result.created).toEqual([]);
      expect(result.failures).toHaveLength(1);
      const failure = result.failures[0]!;
      expect(failure).toMatchObject({ reason: 'REJECTED', text: '内容' });
      expect(failure.reason === 'REJECTED' && failure.error).toBeInstanceOf(LocalizedError);
    });

    it('有会话时新建的待办属于该会话', () => {
      const result = createTodos(['一'], { taskId: 'task-1', sessionId: 'session-1' }, 'zh-CN');
      expect(result.created[0]?.sessionId).toBe('session-1');
    });
  });

  describe('作用域：只能动当前任务 / 会话的待办', () => {
    it('没有作用域、别的任务或别的会话的待办都算找不到', () => {
      const todo = TodoListService.createTodo('一', 'task-1', 'session-1');
      expect(updateTodo(todo.id, { text: '改' }, {})).toEqual({
        ok: false,
        failure: { reason: 'NOT_FOUND', id: todo.id },
      });
      expect(updateTodo(todo.id, { text: '改' }, { taskId: 'task-2' })).toMatchObject({
        ok: false,
      });
      // 有会话时按会话判断，任务相同也不行
      expect(
        updateTodo(todo.id, { text: '改' }, { taskId: 'task-1', sessionId: 'session-2' }),
      ).toMatchObject({ ok: false });
      expect(deleteTodo(todo.id, { taskId: 'task-2' })).toEqual({
        ok: false,
        failure: { reason: 'NOT_FOUND', id: todo.id },
      });
      expect(TodoListService.getTodoById(todo.id)?.text).toBe('一');
    });

    it('不存在的 ID 算找不到', () => {
      expect(updateTodo('missing', { text: '改' }, scope)).toEqual({
        ok: false,
        failure: { reason: 'NOT_FOUND', id: 'missing' },
      });
    });
  });

  describe('updateTodo / updateTodos', () => {
    it('单条更新：返回改前改后，并在没有进行中的待办时推进下一条', () => {
      const first = TodoListService.createTodo('一', 'task-1');
      const second = TodoListService.createTodo('二', 'task-1');
      const result = updateTodo(first.id, { status: 'done' }, scope);
      expect(result).toMatchObject({
        ok: true,
        previous: { id: first.id, status: 'pending' },
        updated: { id: first.id, status: 'done' },
        advanced: { id: second.id, status: 'working' },
      });
    });

    it('单条更新：待办服务拒绝（例如状态非法）时带回原错误', () => {
      const todo = TodoListService.createTodo('一', 'task-1');
      const result = updateTodo(todo.id, { status: 'bogus' as never }, scope);
      expect(result).toMatchObject({ ok: false, failure: { reason: 'REJECTED', id: todo.id } });
    });

    it('批量更新：缺 ID、状态非法、找不到的逐条记失败，其余照常更新', () => {
      const todo = TodoListService.createTodo('一', 'task-1');
      const result = updateTodos(
        [
          { id: '' },
          { id: todo.id, status: 'bogus' as never },
          { id: 'missing', text: '改' },
          { id: todo.id, text: '改好' },
        ],
        scope,
      );
      expect(result.changes).toHaveLength(1);
      expect(result.changes[0]).toMatchObject({
        previous: { text: '一' },
        updated: { text: '改好' },
      });
      expect(result.failures).toEqual([
        { reason: 'ID_REQUIRED' },
        { reason: 'INVALID_STATUS', id: todo.id, status: 'bogus' },
        { reason: 'NOT_FOUND', id: 'missing' },
      ]);
      expect(result.advanced).toMatchObject({ id: todo.id, status: 'working' });
    });

    it('批量更新：一条也没成功时不做推进', () => {
      const todo = TodoListService.createTodo('一', 'task-1');
      const result = updateTodos([{ id: 'missing' }], scope);
      expect(result.changes).toEqual([]);
      expect(result.advanced).toBeNull();
      expect(TodoListService.getTodoById(todo.id)?.status).toBe('pending');
    });
  });

  describe('markTodosDone / markTodosWorking', () => {
    it('标记完成：逐条翻转，完成后把下一条待办推进为进行中', () => {
      const first = TodoListService.createTodo('一', 'task-1');
      const second = TodoListService.createTodo('二', 'task-1');
      const third = TodoListService.createTodo('三', 'task-1');
      const result = markTodosDone([first.id, '', 'missing', second.id], scope);
      expect(result.changes.map((change) => [change.previous.status, change.updated.status])).toEqual(
        [
          ['pending', 'done'],
          ['pending', 'done'],
        ],
      );
      expect(result.failures).toEqual([
        { reason: 'ID_REQUIRED' },
        { reason: 'NOT_FOUND', id: 'missing' },
      ]);
      expect(result.advanced).toMatchObject({ id: third.id, status: 'working' });
    });

    it('标记进行中：不做推进；已完成的待办由服务拒绝', () => {
      const first = TodoListService.createTodo('一', 'task-1');
      const second = TodoListService.createTodo('二', 'task-1');
      TodoListService.markTodoAsDone(second.id);
      const result = markTodosWorking([first.id, second.id], scope);
      expect(result.changes.map((change) => change.updated.status)).toEqual(['working']);
      expect(result.failures).toHaveLength(1);
      expect(result.failures[0]).toMatchObject({ reason: 'REJECTED', id: second.id });
      expect(result.advanced).toBeNull();
    });

    it('一条也没成功时不做推进', () => {
      TodoListService.createTodo('一', 'task-1');
      const result = markTodosDone(['missing'], scope);
      expect(result.changes).toEqual([]);
      expect(result.advanced).toBeNull();
    });
  });

  describe('deleteTodo', () => {
    it('删除并带回被删的待办，随后推进下一条', () => {
      const first = TodoListService.createTodo('一', 'task-1');
      const second = TodoListService.createTodo('二', 'task-1');
      const result = deleteTodo(first.id, scope);
      expect(result).toMatchObject({
        ok: true,
        deleted: { id: first.id, text: '一' },
        advanced: { id: second.id, status: 'working' },
      });
      expect(TodoListService.getTodoById(first.id)).toBeUndefined();
    });
  });

  describe('listTodos / listIncompleteTodos', () => {
    it('有会话时按会话列出，否则按任务；可只看未完成或已完成', () => {
      const a = TodoListService.createTodo('一', 'task-1', 'session-1');
      const b = TodoListService.createTodo('二', 'task-1', 'session-2');
      TodoListService.markTodoAsDone(b.id);
      const ids = (todos: Array<{ id: string }>) => todos.map((todo) => todo.id);
      expect(ids(listTodos({ taskId: 'task-1' }, 'all'))).toEqual([a.id, b.id]);
      expect(ids(listTodos({ taskId: 'task-1' }, 'active'))).toEqual([a.id]);
      expect(ids(listTodos({ taskId: 'task-1' }, 'completed'))).toEqual([b.id]);
      expect(ids(listTodos({ taskId: 'task-1', sessionId: 'session-2' }, 'all'))).toEqual([b.id]);
    });

    it('任务里还没完成的待办', () => {
      const a = TodoListService.createTodo('一', 'task-1');
      const b = TodoListService.createTodo('二', 'task-1');
      TodoListService.createTodo('别的任务', 'task-2');
      TodoListService.markTodoAsDone(a.id);
      expect(listIncompleteTodos('task-1').map((todo) => todo.id)).toEqual([b.id]);
    });
  });
});
