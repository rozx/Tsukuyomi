import './setup';
import { beforeEach, describe, expect, it } from 'vitest';
import {
  clearEarlierChunkTodos,
  createPhaseTodos,
  listPhaseTodos,
  resumePhaseTodos,
} from 'src/services/agent-base/tasks/todos';
import { TodoListService } from 'src/services/todo-list-service';

/**
 * 任务各阶段的预定义待办：站内翻译 / 润色 / 校对任务进入一个阶段时生成的清单
 * （按任务、阶段与第几块区分），与模型自己用待办工具建的待办分开。
 */

const TASK = 'task-1';
const planning = { taskId: TASK, phase: 'planning', chunkIndex: 0 } as const;
const working = { taskId: TASK, phase: 'working', chunkIndex: 0 } as const;

function statuses(): string[] {
  return TodoListService.getTodosByTaskId(TASK).map((todo) => `${todo.text}:${todo.status}`);
}

describe('基底 · 任务各阶段的预定义待办', () => {
  beforeEach(() => {
    TodoListService.clearAllTodos();
  });

  describe('createPhaseTodos', () => {
    it('逐条新建并标上阶段、第几块与界面语言；第一条推进为进行中', () => {
      const created = createPhaseTodos(planning, [{ text: '一' }, { text: '二' }], 'en-US');

      expect(created.map((todo) => [todo.text, todo.status])).toEqual([
        ['一', 'working'],
        ['二', 'pending'],
      ]);
      for (const todo of TodoListService.getTodosByTaskId(TASK)) {
        expect(todo).toMatchObject({
          predefined: true,
          taskState: 'planning',
          chunkIndex: 0,
          uiLocale: 'en-US',
        });
      }
      expect(statuses()).toEqual(['一:working', '二:pending']);
    });

    it('带上这一批要处理的段落', () => {
      const paragraphInputs = [{ id: 'p1', displayIndex: 1 }];
      const [created] = createPhaseTodos(working, [{ text: '第一批', paragraphInputs }], 'zh-CN');

      expect(created?.paragraphInputs).toEqual(paragraphInputs);
      expect(TodoListService.getTodoById(created!.id)?.paragraphInputs).toEqual(paragraphInputs);
    });

    it('任务里已有进行中的待办时不推进', () => {
      const own = TodoListService.createTodo('模型自己建的', TASK);
      TodoListService.updateTodo(own.id, { status: 'working' });

      const created = createPhaseTodos(planning, [{ text: '一' }], 'zh-CN');

      expect(created.map((todo) => todo.status)).toEqual(['pending']);
      expect(statuses()).toEqual(['模型自己建的:working', '一:pending']);
    });

    it('只在这次新建的待办里挑要推进的，不动早先留下的待办', () => {
      TodoListService.createTodo('早先留下的', TASK);

      createPhaseTodos(planning, [{ text: '一' }], 'zh-CN');

      expect(statuses()).toEqual(['早先留下的:pending', '一:working']);
    });

    it('没有要建的待办时什么都不做', () => {
      expect(createPhaseTodos(planning, [], 'zh-CN')).toEqual([]);
      expect(TodoListService.getTodosByTaskId(TASK)).toEqual([]);
    });
  });

  describe('listPhaseTodos', () => {
    it('只给这个任务、这个阶段、这一块的预定义待办', () => {
      createPhaseTodos(planning, [{ text: '规划' }], 'zh-CN');
      createPhaseTodos(working, [{ text: '翻译' }], 'zh-CN');
      createPhaseTodos({ ...working, chunkIndex: 1 }, [{ text: '下一块' }], 'zh-CN');
      createPhaseTodos({ ...working, taskId: 'task-2' }, [{ text: '别的任务' }], 'zh-CN');
      TodoListService.createTodo('模型自己建的', TASK);

      expect(listPhaseTodos(working).map((todo) => todo.text)).toEqual(['翻译']);
      expect(listPhaseTodos({ ...working, chunkIndex: 1 }).map((todo) => todo.text)).toEqual([
        '下一块',
      ]);
      expect(listPhaseTodos({ ...planning, phase: 'review' })).toEqual([]);
    });
  });

  describe('resumePhaseTodos', () => {
    it('这个阶段还没生成过待办：返回 false，不动别的待办', () => {
      TodoListService.createTodo('模型自己建的', TASK);

      expect(resumePhaseTodos(planning)).toBe(false);
      expect(statuses()).toEqual(['模型自己建的:pending']);
    });

    it('已生成过且没有进行中的待办：返回 true，并把第一条未开始的推进为进行中', () => {
      const [first] = createPhaseTodos(planning, [{ text: '一' }, { text: '二' }], 'zh-CN');
      TodoListService.updateTodo(first!.id, { status: 'done' });

      expect(resumePhaseTodos(planning)).toBe(true);
      expect(statuses()).toEqual(['一:done', '二:working']);
    });

    it('已生成过且已有进行中的待办：返回 true，不再推进', () => {
      createPhaseTodos(planning, [{ text: '一' }, { text: '二' }], 'zh-CN');

      expect(resumePhaseTodos(planning)).toBe(true);
      expect(statuses()).toEqual(['一:working', '二:pending']);
    });

    it('别的块生成过不算', () => {
      createPhaseTodos({ ...planning, chunkIndex: 1 }, [{ text: '一' }], 'zh-CN');
      expect(resumePhaseTodos(planning)).toBe(false);
    });
  });

  describe('clearEarlierChunkTodos', () => {
    it('删掉之前各块的待办（没有标块的算第 0 块），保留这一块及之后的', () => {
      createPhaseTodos(planning, [{ text: '第 0 块' }], 'zh-CN');
      TodoListService.createTodo('没有标块', TASK);
      createPhaseTodos({ ...planning, chunkIndex: 1 }, [{ text: '第 1 块' }], 'zh-CN');
      createPhaseTodos({ ...planning, chunkIndex: 2 }, [{ text: '第 2 块' }], 'zh-CN');

      clearEarlierChunkTodos(TASK, 1);
      expect(TodoListService.getTodosByTaskId(TASK).map((todo) => todo.text)).toEqual([
        '第 1 块',
        '第 2 块',
      ]);
    });

    it('第 0 块之前没有东西可清；别的任务的待办不动', () => {
      createPhaseTodos(planning, [{ text: '第 0 块' }], 'zh-CN');
      TodoListService.createTodo('别的任务', 'task-2');

      clearEarlierChunkTodos(TASK, 0);
      expect(statuses()).toEqual(['第 0 块:working']);

      clearEarlierChunkTodos(TASK, 3);
      expect(TodoListService.getTodosByTaskId(TASK)).toEqual([]);
      expect(TodoListService.getTodosByTaskId('task-2')).toHaveLength(1);
    });
  });
});
