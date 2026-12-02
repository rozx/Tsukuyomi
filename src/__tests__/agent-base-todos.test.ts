import './setup';
import { beforeEach, describe, expect, it } from 'vitest';
import {
  afterAdvance,
  createTodos,
  deleteTodo,
  listIncompleteTodos,
  listTodos,
  markTodosDone,
  markTodosWorking,
  todoOperations,
  updateTodo,
  updateTodos,
  type TodoEntry,
  type TodoStorage,
} from 'src/services/agent-base/tasks/todos';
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
      expect(
        result.changes.map((change) => [change.previous.status, change.updated.status]),
      ).toEqual([
        ['pending', 'done'],
        ['pending', 'done'],
      ]);
      expect(result.failures).toEqual([
        { reason: 'ID_REQUIRED' },
        { reason: 'NOT_FOUND', id: 'missing' },
      ]);
      expect(result.advanced).toMatchObject({ id: third.id, status: 'working' });
    });

    it('标记进行中：不做推进；已完成的待办不能再标记为进行中', () => {
      const first = TodoListService.createTodo('一', 'task-1');
      const second = TodoListService.createTodo('二', 'task-1');
      TodoListService.updateTodo(second.id, { status: 'done' });
      const result = markTodosWorking([first.id, second.id], scope);
      expect(result.changes.map((change) => change.updated.status)).toEqual(['working']);
      expect(result.failures).toHaveLength(1);
      expect(result.failures[0]).toMatchObject({ reason: 'ALREADY_DONE', id: second.id });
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
      TodoListService.updateTodo(b.id, { status: 'done' });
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
      TodoListService.updateTodo(a.id, { status: 'done' });
      expect(listIncompleteTodos('task-1').map((todo) => todo.id)).toEqual([b.id]);
    });
  });
});

describe('基底 · 待办规则（存储由各 Agent 提供）', () => {
  interface Entry extends TodoEntry {
    revision: number;
  }

  /** 放在内存里的待办：只存取，不做任何校验 */
  function memoryStorage(initial: Array<Pick<Entry, 'id' | 'status'>> = []) {
    let entries: Entry[] = initial.map((entry) => ({ ...entry, text: entry.id, revision: 0 }));
    let nextId = 1;
    const storage: TodoStorage<Entry> = {
      list: () => entries,
      add: (text) => {
        const entry: Entry = { id: `n${nextId++}`, text, status: 'pending', revision: 0 };
        entries = [...entries, entry];
        return entry;
      },
      patch: (id, fields) => {
        const current = entries.find((entry) => entry.id === id)!;
        const patched = { ...current, ...fields, revision: current.revision + 1 };
        entries = entries.map((entry) => (entry.id === id ? patched : entry));
        return patched;
      },
      remove: (id) => {
        entries = entries.filter((entry) => entry.id !== id);
      },
    };
    return { storage, statuses: () => entries.map((entry) => `${entry.id}:${entry.status}`) };
  }

  it('新建：去掉首尾空白，空白内容记为 CONTENT_REQUIRED，建成后推进第一条待办', () => {
    const { storage, statuses } = memoryStorage();
    const result = todoOperations(storage).create([' 一 ', '  ', '二']);
    expect(result.created.map((todo) => [todo.id, todo.text, todo.status])).toEqual([
      ['n1', '一', 'pending'],
      ['n2', '二', 'pending'],
    ]);
    expect(result.failures).toEqual([{ reason: 'CONTENT_REQUIRED', text: '  ' }]);
    expect(result.advanced).toMatchObject({ id: 'n1', status: 'working' });
    expect(statuses()).toEqual(['n1:working', 'n2:pending']);
  });

  it('新建：已有进行中的待办时不推进；存储写不进去时带回原错误', () => {
    const { storage } = memoryStorage([{ id: 'a', status: 'working' }]);
    expect(todoOperations(storage).create(['一']).advanced).toBeNull();

    const error = new Error('写不进去');
    const failing: TodoStorage<Entry> = {
      ...storage,
      add: () => {
        throw error;
      },
    };
    expect(todoOperations(failing).create(['一'])).toEqual({
      created: [],
      failures: [{ reason: 'REJECTED', text: '一', error }],
      advanced: null,
    });
  });

  it('更新：内容去掉首尾空白；改成空白记为 CONTENT_REQUIRED，不写入', () => {
    const { storage, statuses } = memoryStorage([{ id: 'a', status: 'working' }]);
    const todos = todoOperations(storage);
    expect(todos.update('a', { text: '  改好 ' })).toMatchObject({
      ok: true,
      previous: { id: 'a', text: 'a', revision: 0 },
      updated: { id: 'a', text: '改好', revision: 1 },
      advanced: null,
    });
    expect(todos.update('a', { text: '   ' })).toEqual({
      ok: false,
      failure: { reason: 'CONTENT_REQUIRED', id: 'a', text: '   ' },
    });
    expect(todos.updateAll([{ id: 'a', text: '' }]).failures).toEqual([
      { reason: 'CONTENT_REQUIRED', id: 'a', text: '' },
    ]);
    expect(storage.list()[0]).toMatchObject({ text: '改好', revision: 1 });
    expect(statuses()).toEqual(['a:working']);
  });

  it('批量更新：缺 ID、状态非法、找不到的逐条记失败；有成功的才推进', () => {
    const { storage, statuses } = memoryStorage([
      { id: 'a', status: 'working' },
      { id: 'b', status: 'pending' },
    ]);
    const result = todoOperations(storage).updateAll([
      { id: '' },
      { id: 'a', status: 'bogus' as never },
      { id: 'missing' },
      { id: 'a', status: 'done' },
    ]);
    expect(result.failures).toEqual([
      { reason: 'ID_REQUIRED' },
      { reason: 'INVALID_STATUS', id: 'a', status: 'bogus' },
      { reason: 'NOT_FOUND', id: 'missing' },
    ]);
    expect(result.changes).toHaveLength(1);
    expect(result.advanced).toMatchObject({ id: 'b', status: 'working' });
    expect(statuses()).toEqual(['a:done', 'b:working']);
  });

  it('标记完成：完成后没有进行中的待办时，按先后把第一条待办推进为进行中', () => {
    const { storage, statuses } = memoryStorage([
      { id: 'a', status: 'pending' },
      { id: 'b', status: 'working' },
      { id: 'c', status: 'pending' },
    ]);
    const result = todoOperations(storage).markDone(['b', 'missing']);
    expect(result.changes.map((change) => [change.previous.status, change.updated.status])).toEqual(
      [['working', 'done']],
    );
    expect(result.failures).toEqual([{ reason: 'NOT_FOUND', id: 'missing' }]);
    expect(result.advanced).toMatchObject({ id: 'a', status: 'working' });
    expect(statuses()).toEqual(['a:working', 'b:done', 'c:pending']);
  });

  it('标记进行中：不推进；已完成的待办默认不能再标记为进行中', () => {
    const { storage, statuses } = memoryStorage([
      { id: 'a', status: 'pending' },
      { id: 'b', status: 'done' },
    ]);
    const result = todoOperations(storage).markWorking(['a', 'b']);
    expect(result.changes.map((change) => change.updated.id)).toEqual(['a']);
    expect(result.failures).toEqual([{ reason: 'ALREADY_DONE', id: 'b' }]);
    expect(result.advanced).toBeNull();
    expect(statuses()).toEqual(['a:working', 'b:done']);
  });

  it('标记进行中：规则允许时，已完成的待办可以重新打开', () => {
    const { storage, statuses } = memoryStorage([{ id: 'b', status: 'done' }]);
    const result = todoOperations(storage, { reopenDone: true }).markWorking(['b']);
    expect(result.failures).toEqual([]);
    expect(result.changes[0]).toMatchObject({
      previous: { status: 'done' },
      updated: { status: 'working' },
    });
    expect(statuses()).toEqual(['b:working']);
  });

  it('自动推进：没有进行中的待办时把按先后第一条待办推进为进行中；不需要时为 null', () => {
    const { storage, statuses } = memoryStorage([
      { id: 'a', status: 'done' },
      { id: 'b', status: 'pending' },
      { id: 'c', status: 'pending' },
    ]);
    const todos = todoOperations(storage);
    expect(todos.advance()).toMatchObject({ id: 'b', status: 'working' });
    expect(todos.advance()).toBeNull();
    expect(statuses()).toEqual(['a:done', 'b:working', 'c:pending']);
    expect(todoOperations(memoryStorage([{ id: 'a', status: 'done' }]).storage).advance()).toBe(
      null,
    );
  });

  it('自动推进：规则限定范围时只在范围内挑；范围外有进行中的待办时照样不推进', () => {
    const inScope = (todo: Entry) => todo.id !== 'a';
    const first = memoryStorage([
      { id: 'a', status: 'pending' },
      { id: 'b', status: 'pending' },
    ]);
    expect(todoOperations(first.storage, { advanceWithin: inScope }).advance()).toMatchObject({
      id: 'b',
    });
    expect(first.statuses()).toEqual(['a:pending', 'b:working']);

    const second = memoryStorage([
      { id: 'a', status: 'working' },
      { id: 'b', status: 'pending' },
    ]);
    expect(todoOperations(second.storage, { advanceWithin: inScope }).advance()).toBeNull();
    expect(second.statuses()).toEqual(['a:working', 'b:pending']);
  });

  it('删除：带回被删的待办并推进下一条；找不到时不动', () => {
    const { storage, statuses } = memoryStorage([
      { id: 'a', status: 'working' },
      { id: 'b', status: 'pending' },
    ]);
    const todos = todoOperations(storage);
    expect(todos.remove('missing')).toEqual({
      ok: false,
      failure: { reason: 'NOT_FOUND', id: 'missing' },
    });
    expect(todos.remove('a')).toMatchObject({
      ok: true,
      deleted: { id: 'a' },
      advanced: { id: 'b', status: 'working' },
    });
    expect(statuses()).toEqual(['b:working']);
  });

  it('列出：按新建先后，可只看未完成或已完成', () => {
    const { storage } = memoryStorage([
      { id: 'a', status: 'done' },
      { id: 'b', status: 'working' },
      { id: 'c', status: 'pending' },
    ]);
    const todos = todoOperations(storage);
    const ids = (filter: 'all' | 'active' | 'completed') =>
      todos.list(filter).map((todo) => todo.id);
    expect(ids('all')).toEqual(['a', 'b', 'c']);
    expect(ids('active')).toEqual(['b', 'c']);
    expect(ids('completed')).toEqual(['a']);
  });

  it('afterAdvance：报告推进之后的状态，被推进的那条换成推进后的待办', () => {
    const first: TodoEntry = { id: 'a', text: '一', status: 'pending' };
    const second: TodoEntry = { id: 'b', text: '二', status: 'pending' };
    const advanced: TodoEntry = { ...first, status: 'working' };
    expect(afterAdvance([first, second], advanced)).toEqual([advanced, second]);
    expect(afterAdvance([first, second], null)).toEqual([first, second]);
  });
});
