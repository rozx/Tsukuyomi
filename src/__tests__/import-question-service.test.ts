import './setup';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ImportQuestionService } from '../services/import/import-question-service';
import { ImportRepository } from '../services/import/import-repository';
import { ImportToolExecutor } from '../services/import/import-tool-executor';
import { getDB } from '../utils/indexed-db';
import type { ImportRunContext } from '../models/import';
import type { AIToolCall } from '../services/ai/types/ai-service';

afterEach(() => {
  vi.restoreAllMocks();
});

async function fixture() {
  const created = await ImportRepository.createTask();
  const run: ImportRunContext = { taskId: created.id, runId: 'run', runEpoch: 1, modelId: 'm' };
  const resume = async () => {
    const task = (await ImportRepository.getTask(created.id))!;
    await (await getDB()).put('import-tasks', { ...task, state: 'running', run, runEpoch: 1 });
  };
  await resume();
  const executor = new ImportToolExecutor(run);
  const task = async () => (await ImportRepository.getTask(created.id))!;
  const events = async (kind: string) =>
    (await ImportRepository.listEvents(created.id, { limit: 100 })).items.filter(
      (event) => event.kind === kind,
    );
  /** 执行一次工具调用；给出 resumeId 时是恢复执行同一调用 */
  async function ask(name: string, args: Record<string, unknown>, resumeId?: string) {
    const id = resumeId ?? crypto.randomUUID();
    const call: AIToolCall = {
      id,
      type: 'function',
      function: { name, arguments: JSON.stringify(args) },
    };
    if (!resumeId)
      await ImportRepository.saveStep(created.id, {
        run,
        events: [{ kind: 'tool-call', callId: id, toolName: name, data: call.function.arguments }],
      });
    const outcome = await executor.execute(call, {
      afterResult: (result) => ({
        messages: [{ role: 'assistant', content: '', tool_calls: [call] }, result],
        remainingCalls: [],
        completedCallIds: [call.id],
      }),
    });
    return {
      id,
      pause: outcome.pause,
      result: outcome.result
        ? (JSON.parse(outcome.result.content) as Record<string, unknown>)
        : undefined,
    };
  }
  return { taskId: created.id, task, events, ask, resume };
}

describe('导入 Agent 向用户提问（问题的整理在基底，问题与回答存在导入任务上）', () => {
  it('ask_user：按基底整理问题后存进任务并让出运行，重复执行同一调用不再写入', async () => {
    const { task, events, ask } = await fixture();
    const asked = await ask('ask_user', {
      question: ' 这是哪一部作品？ ',
      suggested_answers: [' 甲 ', '  ', '乙'],
      allow_free_text: false,
      placeholder: '书名',
      submit_label: '提交',
      max_length: 12.7,
    });
    expect(asked).toEqual({ id: asked.id, pause: 'waiting_user', result: undefined });

    const items = [
      {
        question: '这是哪一部作品？',
        suggestedAnswers: ['甲', '乙'],
        allowFreeText: false,
        placeholder: '书名',
        maxLength: 12,
      },
    ];
    const question = (await task()).pendingQuestion!;
    expect(question).toEqual({
      id: question.id,
      toolCallId: asked.id,
      kind: 'general',
      required: true,
      tool: 'ask_user',
      items,
      question: '这是哪一部作品？',
      options: [
        { id: '0', label: '甲' },
        { id: '1', label: '乙' },
      ],
      scopeRevision: 0,
      draftRevision: 0,
    });
    expect((await events('question')).map((event) => [event.toolName, event.data])).toEqual([
      ['ask_user', { questionId: question.id, items }],
    ]);

    expect((await ask('ask_user', { question: '这是哪一部作品？' }, asked.id)).pause).toBe(
      'waiting_user',
    );
    expect((await task()).pendingQuestion).toEqual(question);
    expect(await events('question')).toHaveLength(1);
    expect(await events('tool-result')).toHaveLength(0);
  });

  it('没有候选答案时一定允许自由输入；不合规的长度上限不保存', async () => {
    const { task, ask } = await fixture();
    await ask('ask_user', { question: '作者是谁？', allow_free_text: false, max_length: 0 });
    expect((await task()).pendingQuestion?.items).toEqual([
      { question: '作者是谁？', suggestedAnswers: [], allowFreeText: true },
    ]);
  });

  it('问题为空白或一个问题也没有时报参数错误，不保存问题', async () => {
    const { task, ask } = await fixture();
    const failed = [
      await ask('ask_user', { question: '   ' }),
      await ask('ask_user_batch', { questions: [{ question: '一' }, { question: ' ' }] }),
      await ask('ask_user_batch', { questions: [] }),
    ];
    expect(
      failed.map(({ result }) => (result?.error as { message: string } | undefined)?.message),
    ).toEqual([
      'INVALID_ARGUMENTS: question 不能为空',
      'INVALID_ARGUMENTS: question 不能为空',
      'INVALID_ARGUMENTS: questions 不能为空',
    ]);
    expect((await task()).pendingQuestion).toBeUndefined();
  });

  it('ask_user_batch：回答之后再执行同一调用，按普通问答工具的格式给出结果并移除问题', async () => {
    const { taskId, task, events, ask, resume } = await fixture();
    const asked = await ask('ask_user_batch', {
      questions: [
        { question: '作者是谁？', suggested_answers: ['甲', '乙'] },
        { question: '保留后记？' },
      ],
    });
    const question = (await task()).pendingQuestion!;
    expect(question.question).toBe('作者是谁？\n保留后记？');
    expect(question.options.map((option) => option.label)).toEqual(['甲', '乙']);

    await ImportQuestionService.answer(taskId, question.id, [
      { questionIndex: 1, answer: ' 保留 ' },
      { questionIndex: 0, answer: '乙', selectedIndex: 1 },
    ]);
    await resume();
    const answered = await ask('ask_user_batch', { questions: [] }, asked.id);
    expect(answered.pause).toBeUndefined();
    expect(answered.result).toEqual({
      success: true,
      answers: [
        { question_index: 0, answer: '乙', selected_index: 1 },
        { question_index: 1, answer: '保留' },
      ],
    });
    expect((await task()).pendingQuestion).toBeUndefined();
    const results = await events('tool-result');
    expect(results.map((event) => [event.callId, event.data])).toEqual([
      [asked.id, answered.result],
    ]);
  });
});
