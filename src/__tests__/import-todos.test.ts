import './setup';
import { describe, expect, it } from 'vitest';
import type { ImportTask, ImportTodo } from '../models/import';
import { applyImportTodoTool } from '../services/import/import-todos';

function taskWith(...todos: Array<[id: string, status: ImportTodo['status']]>): ImportTask {
  return {
    todos: todos.map(([id, status]) => ({
      id,
      text: `待办 ${id}`,
      status,
      createdAt: 1,
      updatedAt: 1,
    })),
  } as ImportTask;
}

const statuses = (task: ImportTask) => task.todos.map((todo) => `${todo.id}:${todo.status}`);

describe('导入任务的待办工具（规则在基底，待办存在导入任务上）', () => {
  it('create_todo：items 或 text 新建，第一条推进为进行中；记录只含原有字段', () => {
    const task = taskWith();
    const batch = applyImportTodoTool(task, 'create_todo', { items: [' 检查目录 ', '提取正文'] });
    const [first, second] = task.todos;
    expect(batch).toEqual({
      success: true,
      todos: [
        { id: first!.id, text: '检查目录', status: 'working' },
        { id: second!.id, text: '提取正文', status: 'pending' },
      ],
    });
    expect(first!.id).toMatch(/^[0-9a-f]{8}$/);
    expect(Object.keys(first!).sort()).toEqual(['createdAt', 'id', 'status', 'text', 'updatedAt']);

    const single = applyImportTodoTool(task, 'create_todo', { text: '预览' });
    expect(single).toEqual({
      success: true,
      todos: [{ id: task.todos[2]!.id, text: '预览', status: 'pending' }],
    });
    expect(task.todos.map((todo) => todo.status)).toEqual(['working', 'pending', 'pending']);
  });

  it('create_todo：内容为空白或没有内容时报参数错误', () => {
    expect(() => applyImportTodoTool(taskWith(), 'create_todo', { items: ['一', ' '] })).toThrow(
      'INVALID_ARGUMENTS: 待办内容不能为空',
    );
    expect(() => applyImportTodoTool(taskWith(), 'create_todo', {})).toThrow(
      'INVALID_ARGUMENTS: 待办内容不能为空',
    );
  });

  it('update_todos：单条或 items；结果是各条改完时的状态，随后才做推进', () => {
    const task = taskWith(['a', 'working'], ['b', 'pending']);
    expect(
      applyImportTodoTool(task, 'update_todos', { id: 'b', text: ' 提取第 1–10 章 ' }),
    ).toEqual({ success: true, todos: [{ id: 'b', text: '提取第 1–10 章', status: 'pending' }] });
    expect(task.todos[1]).toMatchObject({ text: '提取第 1–10 章', createdAt: 1 });
    expect(task.todos[1]!.updatedAt).toBeGreaterThan(1);

    const result = applyImportTodoTool(task, 'update_todos', {
      items: [
        { id: 'a', status: 'done' },
        { id: 'b', status: 'pending' },
      ],
    });
    expect(result.todos).toEqual([
      { id: 'a', text: '待办 a', status: 'done' },
      { id: 'b', text: '提取第 1–10 章', status: 'pending' },
    ]);
    expect(statuses(task)).toEqual(['a:done', 'b:working']);
  });

  it('update_todos：找不到、内容为空白、缺少 id 与 items 时报原有的错误', () => {
    const task = taskWith(['a', 'working']);
    expect(() => applyImportTodoTool(task, 'update_todos', { id: 'missing', text: '改' })).toThrow(
      'TODO_NOT_FOUND: 待办事项不存在: missing',
    );
    expect(() => applyImportTodoTool(task, 'update_todos', { items: [{ id: '' }] })).toThrow(
      'TODO_NOT_FOUND: 待办事项不存在: ',
    );
    expect(() => applyImportTodoTool(task, 'update_todos', { id: 'a', text: '  ' })).toThrow(
      'INVALID_ARGUMENTS: 待办内容不能为空',
    );
    expect(() => applyImportTodoTool(task, 'update_todos', { text: '改' })).toThrow(
      'INVALID_ARGUMENTS:',
    );
  });

  it('mark_todo_done：id 与 ids 一起生效，完成后推进下一条并报回 autoAdvanced', () => {
    const task = taskWith(['a', 'working'], ['b', 'pending'], ['c', 'pending'], ['d', 'pending']);
    expect(applyImportTodoTool(task, 'mark_todo_done', { ids: ['a'], id: 'b' })).toEqual({
      success: true,
      todos: [
        { id: 'a', text: '待办 a', status: 'done' },
        { id: 'b', text: '待办 b', status: 'done' },
      ],
      autoAdvanced: { id: 'c', text: '待办 c', status: 'working' },
    });
    expect(statuses(task)).toEqual(['a:done', 'b:done', 'c:working', 'd:pending']);
    expect(() => applyImportTodoTool(task, 'mark_todo_done', { ids: ['d', 'missing'] })).toThrow(
      'TODO_NOT_FOUND: 待办事项不存在: missing',
    );
    expect(() => applyImportTodoTool(task, 'mark_todo_done', {})).toThrow('INVALID_ARGUMENTS:');
  });

  it('mark_todo_working：不做推进；已完成的待办可以重新标记为进行中', () => {
    const task = taskWith(['a', 'done'], ['b', 'pending']);
    expect(applyImportTodoTool(task, 'mark_todo_working', { id: 'a' })).toEqual({
      success: true,
      todos: [{ id: 'a', text: '待办 a', status: 'working' }],
    });
    expect(statuses(task)).toEqual(['a:working', 'b:pending']);
  });

  it('delete_todo：按去掉首尾空白的 id 删除并推进下一条', () => {
    const task = taskWith(['a', 'working'], ['b', 'pending']);
    expect(applyImportTodoTool(task, 'delete_todo', { id: ' a ' })).toEqual({
      success: true,
      todo: { id: 'a', text: '待办 a', status: 'working' },
    });
    expect(statuses(task)).toEqual(['b:working']);
    expect(() => applyImportTodoTool(task, 'delete_todo', { id: 'missing' })).toThrow(
      'TODO_NOT_FOUND: 待办事项不存在: missing',
    );
    expect(() => applyImportTodoTool(task, 'delete_todo', { id: ' ' })).toThrow(
      'INVALID_ARGUMENTS: 待办内容不能为空',
    );
  });

  it('list_todos：按新建先后列出并计数，可只看未完成或已完成', () => {
    const task = taskWith(['a', 'done'], ['b', 'working'], ['c', 'pending']);
    const ids = (filter?: string) =>
      (applyImportTodoTool(task, 'list_todos', { filter }).todos as ImportTodo[]).map(
        (todo) => todo.id,
      );
    expect(applyImportTodoTool(task, 'list_todos', {})).toEqual({
      success: true,
      todos: [
        { id: 'a', text: '待办 a', status: 'done' },
        { id: 'b', text: '待办 b', status: 'working' },
        { id: 'c', text: '待办 c', status: 'pending' },
      ],
      count: 3,
    });
    expect(ids('active')).toEqual(['b', 'c']);
    expect(ids('completed')).toEqual(['a']);
    expect(statuses(task)).toEqual(['a:done', 'b:working', 'c:pending']);
  });
});
