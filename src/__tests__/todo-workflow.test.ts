import './setup';
import { TodoWorkflow } from 'src/services/ai/tasks/utils/todo-workflow';
import { TodoListService } from 'src/services/todo-list-service';
import { describe, test, expect, beforeEach } from 'bun:test';

describe('TodoWorkflow', () => {
  const taskId = 'test-task-workflow';

  beforeEach(() => {
    TodoListService.clearAllTodos();
  });

  describe('generateForState — template generation', () => {
    test('translation planning 应生成 5 个预定义待办（含并入的数据维护项）', () => {
      const workflow = new TodoWorkflow('translation', taskId);
      const todos = workflow.generateForState('planning');

      expect(todos).toHaveLength(5);
      expect(todos[0]!.text).toContain('确认角色、术语、记忆信息');
      expect(todos[1]!.text).toContain('获取前后文上下文');
      expect(todos[2]!.text).toContain('确认角色口吻与敬语策略');
      expect(todos[3]!.text).toContain('确认翻译策略');
      // 原 preparing 阶段的三条创建/更新项已并入 planning 末尾
      expect(todos[4]!.text).toContain('创建/更新术语、角色、记忆');
      expect(todos[4]!.text).toContain('推荐更新已有记忆而非新建');
      todos.forEach((t) => {
        expect(t.predefined).toBe(true);
      });
      // 自动推进：第一条被标记为 working，其余保持 pending
      expect(todos[0]!.status).toBe('working');
      todos.slice(1).forEach((t) => {
        expect(t.status).toBe('pending');
      });
    });

    test('preparing 阶段已并入 planning，不再生成待办', () => {
      for (const taskType of ['translation', 'polish'] as const) {
        const workflow = new TodoWorkflow(taskType, taskId);
        expect(workflow.generateForState('preparing')).toHaveLength(0);
      }
    });

    test('polish planning 应生成 5 个预定义待办', () => {
      const workflow = new TodoWorkflow('polish', taskId);
      const todos = workflow.generateForState('planning');

      expect(todos).toHaveLength(5);
      expect(todos[4]!.text).toContain('创建/更新术语、角色、记忆');
    });

    test('translation review 应生成 3 个预定义待办', () => {
      const workflow = new TodoWorkflow('translation', taskId);
      const todos = workflow.generateForState('review');

      expect(todos).toHaveLength(3);
      expect(todos[0]!.text).toContain('校对译文与原文一致性');
      expect(todos[1]!.text).toContain('add_translation_batch');
      expect(todos[2]!.text).toContain('更新术语、角色、记忆');
    });

    test('polish/proofreading 没有 review 阶段，不应生成 review 待办', () => {
      for (const taskType of ['polish', 'proofreading'] as const) {
        const workflow = new TodoWorkflow(taskType, taskId);
        expect(workflow.generateForState('review')).toHaveLength(0);
      }
    });

    test('end 状态不应生成任何待办', () => {
      const workflow = new TodoWorkflow('translation', taskId);
      const todos = workflow.generateForState('end');

      expect(todos).toHaveLength(0);
    });
  });

  describe('generateForState — first-entry-only', () => {
    test('重复进入同一状态不应重新生成待办', () => {
      const workflow = new TodoWorkflow('translation', taskId);
      const first = workflow.generateForState('planning');
      const second = workflow.generateForState('planning');

      expect(first).toHaveLength(5);
      expect(second).toHaveLength(0);

      const allTodos = TodoListService.getTodosByTaskId(taskId);
      expect(allTodos).toHaveLength(5);
    });

    test('不同状态各自独立生成待办', () => {
      const workflow = new TodoWorkflow('translation', taskId);
      workflow.generateForState('planning');
      workflow.generateForState('review');

      const allTodos = TodoListService.getTodosByTaskId(taskId);
      expect(allTodos).toHaveLength(8); // planning 5 + review 3
    });
  });

  describe('generateForState — verbose working todos', () => {
    const chunkText = `[1] [ID: abc12345] 原文: これは最初の段落です。テスト
翻译:

[2] [ID: def67890] 原文: 次の段落は少し長くなります。
翻译:

[3] [ID: ghi11111] 原文: 三番目の段落です。
翻译:

`;

    test('应生成包含段落信息的 working 待办', () => {
      const workflow = new TodoWorkflow('translation', taskId);
      const todos = workflow.generateForState('working', {
        paragraphIds: ['abc12345', 'def67890', 'ghi11111'],
        paragraphInputs: [
          { id: 'abc12345', displayIndex: 1 },
          { id: 'def67890', displayIndex: 2 },
          { id: 'ghi11111', displayIndex: 3 },
        ],
        chunkText,
        chunkIndex: 1,
        chapterTitle: undefined,
      });

      expect(todos).toHaveLength(1); // 3 paragraphs < 10, single batch
      expect(todos[0]!.text).toContain('abc12345');
      expect(todos[0]!.text).toContain('def67890');
      expect(todos[0]!.text).toContain('ghi11111');
      expect(todos[0]!.text).toContain('[1] [abc12345]');
      expect(todos[0]!.text).toContain('[3] [ghi11111]');
      // 待办文本只列段落编号与 ID，不带原文预览，避免长原文反复进入上下文
      expect(todos[0]!.text).not.toContain('これは最初の段落です');
      expect(todos[0]!.text).not.toContain('三番目の段落です');
    });

    test('第一个 chunk 有标题时应生成标题翻译待办', () => {
      const workflow = new TodoWorkflow('translation', taskId);
      const todos = workflow.generateForState('working', {
        paragraphIds: ['abc12345'],
        chunkText: '[1] [ID: abc12345] 原文: テスト\n翻译: \n\n',
        chunkIndex: 0,
        chapterTitle: '第一章 はじまり',
      });

      expect(todos).toHaveLength(2); // title todo + batch todo
      expect(todos[0]!.text).toContain('翻译章节标题');
      expect(todos[0]!.text).toContain('第一章 はじまり');
    });

    test('非第一个 chunk 不应生成标题翻译待办', () => {
      const workflow = new TodoWorkflow('translation', taskId);
      const todos = workflow.generateForState('working', {
        paragraphIds: ['abc12345'],
        chunkText: '[1] [ID: abc12345] 原文: テスト\n翻译: \n\n',
        chunkIndex: 1,
        chapterTitle: '第一章 はじまり',
      });

      expect(todos).toHaveLength(1); // only batch todo, no title
      expect(todos[0]!.text).not.toContain('翻译章节标题');
    });
  });

  describe('generateForState — 自动推进第一项', () => {
    test('planning 生成后第一条待办应自动标记为 working，其余保持 pending', () => {
      const workflow = new TodoWorkflow('translation', taskId);
      const todos = workflow.generateForState('planning');

      expect(todos[0]!.status).toBe('working');
      todos.slice(1).forEach((t) => {
        expect(t.status).toBe('pending');
      });

      const stored = TodoListService.getTodosByTaskId(taskId);
      expect(stored.filter((t) => t.status === 'working')).toHaveLength(1);
    });

    test('任务已有 working 待办时生成新待办不应再提升', () => {
      const adHoc = TodoListService.createTodo('进行中的自定义待办', taskId);
      TodoListService.updateTodo(adHoc.id, { status: 'working' });

      const workflow = new TodoWorkflow('translation', taskId);
      const todos = workflow.generateForState('planning');

      todos.forEach((t) => {
        expect(t.status).toBe('pending');
      });
    });

    test('working 状态的动态待办第一条也应自动标记为 working', () => {
      const workflow = new TodoWorkflow('translation', taskId);
      const planningTodos = workflow.generateForState('planning');
      planningTodos.forEach((t) => TodoListService.updateTodo(t.id, { status: 'done' }));

      const todos = workflow.generateForState('working', {
        paragraphIds: ['abc12345'],
        chunkText: '[1] [ID: abc12345] 原文: テスト\n翻译: \n\n',
        chunkIndex: 0,
        chapterTitle: '第一章',
      });

      expect(todos[0]!.status).toBe('working');
      todos.slice(1).forEach((t) => {
        expect(t.status).toBe('pending');
      });
    });
  });

  describe('checkGate', () => {
    test('所有预定义待办完成时应允许转换', () => {
      const workflow = new TodoWorkflow('translation', taskId);
      const todos = workflow.generateForState('planning');

      todos.forEach((t) => {
        TodoListService.updateTodo(t.id, { status: 'working' });
        TodoListService.updateTodo(t.id, { status: 'done' });
      });
      const gate = workflow.checkGate('planning');

      expect(gate.allowed).toBe(true);
      expect(gate.incompleteItems).toHaveLength(0);
    });

    test('有未完成的预定义待办时应阻塞转换', () => {
      const workflow = new TodoWorkflow('translation', taskId);
      const todos = workflow.generateForState('planning');

      TodoListService.updateTodo(todos[0]!.id, { status: 'working' });
      TodoListService.updateTodo(todos[0]!.id, { status: 'done' });
      TodoListService.updateTodo(todos[1]!.id, { status: 'working' });
      TodoListService.updateTodo(todos[1]!.id, { status: 'done' });
      const gate = workflow.checkGate('planning');

      expect(gate.allowed).toBe(false);
      expect(gate.incompleteItems).toHaveLength(3);
    });

    test('agent 自创的 ad-hoc 待办不应阻塞转换', () => {
      const workflow = new TodoWorkflow('translation', taskId);
      const todos = workflow.generateForState('planning');

      todos.forEach((t) => {
        TodoListService.updateTodo(t.id, { status: 'working' });
        TodoListService.updateTodo(t.id, { status: 'done' });
      });

      // 创建一个 ad-hoc 待办（没有 predefined 标记）
      TodoListService.createTodo('自定义待办', taskId);

      const gate = workflow.checkGate('planning');
      expect(gate.allowed).toBe(true);
    });

    test('未初始化的状态不应阻塞转换', () => {
      const workflow = new TodoWorkflow('translation', taskId);
      const gate = workflow.checkGate('planning');

      expect(gate.allowed).toBe(true);
    });
  });

  describe('buildTodoContextBlock', () => {
    test('应构建包含三种状态的上下文块', () => {
      const workflow = new TodoWorkflow('translation', taskId);
      const todos = workflow.generateForState('planning');

      TodoListService.updateTodo(todos[0]!.id, { status: 'working' });
      TodoListService.updateTodo(todos[0]!.id, { status: 'done' });
      TodoListService.updateTodo(todos[1]!.id, { status: 'working' });

      const block = workflow.buildTodoContextBlock('planning');

      expect(block).toContain('【待办清单】');
      expect(block).toContain('✅');
      expect(block).toContain('→');
      expect(block).toContain('☐');
      expect(block).toContain('当前任务');
      expect(block).toContain('完成所有待办后方可进入下一阶段');
    });

    test('所有待办完成时应显示完成消息', () => {
      const workflow = new TodoWorkflow('translation', taskId);
      const todos = workflow.generateForState('planning');

      todos.forEach((t) => {
        TodoListService.updateTodo(t.id, { status: 'working' });
        TodoListService.updateTodo(t.id, { status: 'done' });
      });

      const block = workflow.buildTodoContextBlock('planning');

      expect(block).toContain('所有待办已完成，可以进入下一阶段');
    });

    test('无待办时应返回空字符串', () => {
      const workflow = new TodoWorkflow('translation', taskId);
      const block = workflow.buildTodoContextBlock('planning');

      expect(block).toBe('');
    });
  });

  describe('chunk 隔离（多 chunk 回归）', () => {
    // 回归测试：text-task-processor 漏传 chunkIndex 导致 TodoWorkflow 对所有 chunk 都用 0，
    // 结果 chunk 2 继承 chunk 1 的 done 待办，整个状态机被旁路，141/285 段落未被翻译。
    // 这组测试直接验证 TodoWorkflow 在 chunkIndex 正确传入后的隔离行为。

    const chunkText0 = '[1] [ID: p1] 原文: 第一段\n翻译: \n\n[2] [ID: p2] 原文: 第二段\n翻译: \n\n';
    const chunkText1 = '[3] [ID: p3] 原文: 第三段\n翻译: \n\n[4] [ID: p4] 原文: 第四段\n翻译: \n\n';

    test('chunk-1 应为所有阶段生成自己的待办，而非继承 chunk-0', () => {
      // chunk-0 完成所有状态的待办
      const workflow0 = new TodoWorkflow('translation', taskId, 0);
      const p0 = workflow0.generateForState('planning');
      const w0 = workflow0.generateForState('working', {
        paragraphIds: ['p1', 'p2'],
        chunkText: chunkText0,
        chunkIndex: 0,
      });
      const r0 = workflow0.generateForState('review');
      [...p0, ...w0, ...r0].forEach((t) => {
        TodoListService.updateTodo(t.id, { status: 'done' });
      });

      // chunk-1 启动
      const workflow1 = new TodoWorkflow('translation', taskId, 1);
      const p1 = workflow1.generateForState('planning');
      const w1 = workflow1.generateForState('working', {
        paragraphIds: ['p3', 'p4'],
        chunkText: chunkText1,
        chunkIndex: 1,
      });
      const r1 = workflow1.generateForState('review');

      // 每个 chunk 都必须有自己完整且隔离的阶段待办
      expect(p1).toHaveLength(5);
      p1.forEach((t) => {
        expect(t.taskState).toBe('planning');
        expect(t.chunkIndex).toBe(1);
      });
      // working/review 也必须正确创建（不被 chunk-0 的 hasGenerated 检查误判）
      expect(w1).toHaveLength(1);
      expect(w1[0]!.text).toContain('p3');
      expect(w1[0]!.text).toContain('p4');
      expect(w1[0]!.chunkIndex).toBe(1);
      expect(r1).toHaveLength(3);
      r1.forEach((t) => expect(t.chunkIndex).toBe(1));
    });

    test('chunk-1 的 checkGate 不应被 chunk-0 已完成的 working 待办误判为通过', () => {
      // chunk-0 working 全部完成
      const workflow0 = new TodoWorkflow('translation', taskId, 0);
      const w0 = workflow0.generateForState('working', {
        paragraphIds: ['p1'],
        chunkText: '[1] [ID: p1] 原文: 测试\n翻译: \n\n',
        chunkIndex: 0,
      });
      w0.forEach((t) => {
        TodoListService.updateTodo(t.id, { status: 'working' });
        TodoListService.updateTodo(t.id, { status: 'done' });
      });

      // chunk-1 创建自己的 working 待办，尚未完成
      const workflow1 = new TodoWorkflow('translation', taskId, 1);
      workflow1.generateForState('working', {
        paragraphIds: ['p2'],
        chunkText: '[2] [ID: p2] 原文: 第二段\n翻译: \n\n',
        chunkIndex: 1,
      });

      const gate = workflow1.checkGate('working');
      expect(gate.allowed).toBe(false);
      expect(gate.incompleteItems).toHaveLength(1);
      expect(gate.incompleteItems[0]!.chunkIndex).toBe(1);
    });

    test('chunk-1 的 buildTodoContextBlock 不应包含 chunk-0 的待办', () => {
      // chunk-0 创建并完成 working 待办
      const workflow0 = new TodoWorkflow('translation', taskId, 0);
      const w0 = workflow0.generateForState('working', {
        paragraphIds: ['p1'],
        chunkText: '[1] [ID: p1] 原文: 测试\n翻译: \n\n',
        chunkIndex: 0,
      });
      w0.forEach((t) => {
        TodoListService.updateTodo(t.id, { status: 'working' });
        TodoListService.updateTodo(t.id, { status: 'done' });
      });
      const chunk0TodoId = w0[0]!.id;

      // chunk-1 创建自己的 working 待办
      const workflow1 = new TodoWorkflow('translation', taskId, 1);
      const w1 = workflow1.generateForState('working', {
        paragraphIds: ['p2'],
        chunkText: '[2] [ID: p2] 原文: 第二段\n翻译: \n\n',
        chunkIndex: 1,
      });

      const block = workflow1.buildTodoContextBlock('working');
      expect(block).toContain(w1[0]!.id);
      expect(block).not.toContain(chunk0TodoId);
      expect(block).toContain('p2');
      expect(block).not.toContain('p1');
      // 不能出现"全部完成"误导 AI 提前结束
      expect(block).not.toContain('所有待办已完成');
    });

    test('chunk-1 的 planning 应生成自己的待办并由 checkGate 阻止提前切换', () => {
      // chunk-0 完成 planning 待办
      const workflow0 = new TodoWorkflow('translation', taskId, 0);
      const p0 = workflow0.generateForState('planning');
      p0.forEach((t) => {
        TodoListService.updateTodo(t.id, { status: 'working' });
        TodoListService.updateTodo(t.id, { status: 'done' });
      });

      // chunk-1 调用 planning，应生成当前 chunk 自己的待办
      const workflow1 = new TodoWorkflow('translation', taskId, 1);
      const p1 = workflow1.generateForState('planning');
      expect(p1).toHaveLength(5);
      p1.forEach((todo) => expect(todo.chunkIndex).toBe(1));

      // 当前 chunk 的 planning 待办未完成，gate 必须阻止提前切换
      const gate = workflow1.checkGate('planning');
      expect(gate.allowed).toBe(false);
      expect(gate.incompleteItems).toHaveLength(5);

      // 上下文只包含 chunk-1 的 planning 待办，不泄露 chunk-0
      const block = workflow1.buildTodoContextBlock('planning');
      expect(block).toContain(p1[0]!.id);
      expect(block).not.toContain(p0[0]!.id);
    });
  });

  describe('chunk 切换时清空上一个 chunk 的待办', () => {
    test('构造 chunk-1 workflow 时应从 storage 删除 chunk-0 的预定义待办', () => {
      // chunk-0 创建 planning + working + review 预定义待办并标记完成
      const workflow0 = new TodoWorkflow('translation', taskId, 0);
      workflow0.generateForState('planning');
      workflow0.generateForState('working', {
        paragraphIds: ['p1'],
        chunkText: '[1] [ID: p1] 原文: 测试\n翻译: \n\n',
        chunkIndex: 0,
      });
      workflow0.generateForState('review');

      const beforeSwitch = TodoListService.getTodosByTaskId(taskId);
      expect(beforeSwitch.length).toBeGreaterThan(0);

      // 构造 chunk-1 workflow — 应清掉 chunk-0 的全部待办
      new TodoWorkflow('translation', taskId, 1);

      const afterSwitch = TodoListService.getTodosByTaskId(taskId);
      expect(afterSwitch).toHaveLength(0);
    });

    test('构造 chunk-1 workflow 时应清掉 ad-hoc 待办（无 chunkIndex 标记）', () => {
      // chunk-0 期间 agent 调 create_todo 创建的 ad-hoc 待办（不带 chunkIndex）
      TodoListService.createTodo('agent 自创的待办', taskId);
      TodoListService.createTodo('另一条 ad-hoc', taskId);

      expect(TodoListService.getTodosByTaskId(taskId)).toHaveLength(2);

      // 切换到 chunk-1
      new TodoWorkflow('translation', taskId, 1);

      expect(TodoListService.getTodosByTaskId(taskId)).toHaveLength(0);
    });

    test('chunk-1 workflow 构造后仍能正常生成自己的待办', () => {
      // chunk-0 留下一些待办
      const workflow0 = new TodoWorkflow('translation', taskId, 0);
      workflow0.generateForState('planning');

      // 切换到 chunk-1
      const workflow1 = new TodoWorkflow('translation', taskId, 1);
      const w1 = workflow1.generateForState('working', {
        paragraphIds: ['p2'],
        chunkText: '[2] [ID: p2] 原文: 第二段\n翻译: \n\n',
        chunkIndex: 1,
      });

      expect(w1).toHaveLength(1);
      expect(w1[0]!.chunkIndex).toBe(1);
      // storage 里只剩 chunk-1 自己的
      const all = TodoListService.getTodosByTaskId(taskId);
      expect(all).toHaveLength(1);
      expect(all[0]!.id).toBe(w1[0]!.id);
    });

    test('chunk-0 自身构造（chunkIndex=0）不应清掉其它 task 的待办', () => {
      const otherTaskId = 'other-task';
      TodoListService.createTodo('其它 task 的待办', otherTaskId);

      new TodoWorkflow('translation', taskId, 0);

      expect(TodoListService.getTodosByTaskId(otherTaskId)).toHaveLength(1);
    });

    test('chunk-2 构造应同时清掉 chunk-0 和 chunk-1 的残留待办', () => {
      // chunk-0 残留
      const workflow0 = new TodoWorkflow('translation', taskId, 0);
      workflow0.generateForState('planning');

      // chunk-1 残留（构造后 chunk-0 被清，但 chunk-1 自己生成的留下）
      const workflow1 = new TodoWorkflow('translation', taskId, 1);
      workflow1.generateForState('working', {
        paragraphIds: ['p1'],
        chunkText: '[1] [ID: p1] 原文: 一\n翻译: \n\n',
        chunkIndex: 1,
      });
      expect(TodoListService.getTodosByTaskId(taskId).length).toBeGreaterThan(0);

      // chunk-2 构造 — 清掉 chunk-1 的残留
      new TodoWorkflow('translation', taskId, 2);
      expect(TodoListService.getTodosByTaskId(taskId)).toHaveLength(0);
    });
  });
});
