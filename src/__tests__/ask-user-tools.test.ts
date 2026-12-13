import './setup';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import { askUserTools } from 'src/services/ai/tools/ask-user-tools';
import type { ToolContext } from 'src/services/ai/tools/types';

type Bridges = { __lunaAskUser?: unknown; __lunaAskUserBatch?: unknown };

describe('站内的 ask_user / ask_user_batch（问题的整理与结果的写法在基底）', () => {
  const bridges: Bridges = {};
  const tool = (name: string) => askUserTools.find((t) => t.definition.function.name === name)!;
  const run = async (name: string, args: Record<string, unknown>, onAction = vi.fn()) => ({
    result: JSON.parse(
      await tool(name).handler(args, { onAction } as unknown as ToolContext),
    ) as Record<string, unknown>,
    actions: onAction.mock.calls.map(([action]) => (action as { data: unknown }).data),
  });

  beforeEach(() => {
    vi.stubGlobal('window', bridges);
    setActivePinia(createPinia());
  });

  afterEach(() => {
    delete bridges.__lunaAskUser;
    delete bridges.__lunaAskUserBatch;
    vi.unstubAllGlobals();
  });

  it('ask_user：把问题交给界面，回答写成结果并上报操作', async () => {
    const ask = vi.fn().mockResolvedValue({ cancelled: false, answer: '乙', selected_index: 1 });
    bridges.__lunaAskUser = ask;
    const { result, actions } = await run('ask_user', {
      question: ' 这是哪一部？ ',
      suggested_answers: ['甲', '乙'],
      allow_free_text: false,
      placeholder: '书名',
      submit_label: '提交',
      cancel_label: '跳过',
      max_length: 20,
    });
    expect(ask).toHaveBeenCalledWith({
      question: '这是哪一部？',
      suggested_answers: ['甲', '乙'],
      allow_free_text: false,
      placeholder: '书名',
      submit_label: '提交',
      cancel_label: '跳过',
      max_length: 20,
    });
    expect(result).toEqual({
      success: true,
      question: '这是哪一部？',
      answer: '乙',
      selected_index: 1,
    });
    expect(actions).toEqual([
      {
        tool_name: 'ask_user',
        question: '这是哪一部？',
        suggested_answers: ['甲', '乙'],
        answer: '乙',
        selected_index: 1,
      },
    ]);
  });

  it('ask_user：只带给出的字段；用户取消时结果为 cancelled', async () => {
    const ask = vi.fn().mockResolvedValue({ cancelled: true });
    bridges.__lunaAskUser = ask;
    const { result, actions } = await run('ask_user', { question: '继续吗？' });
    expect(ask).toHaveBeenCalledWith({ question: '继续吗？' });
    expect(result).toEqual({ success: false, cancelled: true, question: '继续吗？' });
    expect(actions).toEqual([{ tool_name: 'ask_user', question: '继续吗？', cancelled: true }]);
  });

  it('ask_user：问题为空白时报 QUESTION_REQUIRED，不提问', async () => {
    const ask = vi.fn();
    bridges.__lunaAskUser = ask;
    const { result } = await run('ask_user', { question: '   ' });
    expect(result).toMatchObject({ success: false, error_code: 'QUESTION_REQUIRED' });
    expect(ask).not.toHaveBeenCalled();
  });

  it('ask_user：候选答案与长度上限按基底整理后才交给界面', async () => {
    const ask = vi.fn().mockResolvedValue({ cancelled: false, answer: '乙', selected_index: 1 });
    bridges.__lunaAskUser = ask;
    const { actions } = await run('ask_user', {
      question: '哪一部？',
      suggested_answers: [' 甲 ', '  ', '乙'],
      max_length: 0,
    });
    expect(ask).toHaveBeenCalledWith({ question: '哪一部？', suggested_answers: ['甲', '乙'] });
    expect(actions[0]).toMatchObject({ suggested_answers: ['甲', '乙'] });

    await run('ask_user', { question: '作者是谁？', allow_free_text: false });
    expect(ask).toHaveBeenLastCalledWith({ question: '作者是谁？', allow_free_text: true });
  });

  it('ask_user_batch：空白的问题跳过但保留序号，回答按序号写成结果', async () => {
    const answers = [
      { question_index: 0, answer: 'A1', selected_index: 0 },
      { question_index: 2, answer: 'A3' },
    ];
    const ask = vi.fn().mockResolvedValue({ cancelled: false, answers });
    bridges.__lunaAskUserBatch = ask;
    const { result, actions } = await run('ask_user_batch', {
      questions: [
        { question: ' Q1 ', suggested_answers: ['A1'] },
        { question: '   ' },
        { question: 'Q3' },
      ],
    });
    expect(ask).toHaveBeenCalledWith({
      questions: [
        { question: 'Q1', suggested_answers: ['A1'] },
        { question: '' },
        { question: 'Q3' },
      ],
    });
    expect(result).toEqual({ success: true, answers });
    expect(actions).toEqual([
      { tool_name: 'ask_user_batch', questions: ['Q1', '', 'Q3'], answers },
    ]);
  });

  it('ask_user_batch：用户取消时带上已答的部分；全是空白问题时报 QUESTIONS_REQUIRED', async () => {
    const answers = [{ question_index: 0, answer: 'A1' }];
    const ask = vi.fn().mockResolvedValue({ cancelled: true, answers });
    bridges.__lunaAskUserBatch = ask;
    const cancelled = await run('ask_user_batch', { questions: [{ question: 'Q1' }] });
    expect(cancelled.result).toEqual({ success: false, cancelled: true, answers });
    expect(cancelled.actions).toEqual([
      { tool_name: 'ask_user_batch', questions: ['Q1'], answers, cancelled: true },
    ]);

    ask.mockClear();
    const empty = await run('ask_user_batch', { questions: [{ question: ' ' }, {}] });
    expect(empty.result).toMatchObject({ success: false, error_code: 'QUESTIONS_REQUIRED' });
    expect(ask).not.toHaveBeenCalled();
  });
});
