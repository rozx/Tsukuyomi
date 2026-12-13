import './setup';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import {
  ANSWER_PENDING,
  askUserQuestion,
  askUserQuestions,
  askUserThrough,
  describeAnswer,
  describeAnswers,
  isAskUserSkippedForBook,
  readUserQuestion,
  readUserQuestions,
} from 'src/services/agent-base/tasks/user-questions';
import { GlobalConfig } from 'src/services/global-config-cache';
import { useBooksStore } from 'src/stores/books';

type Bridges = { __lunaAskUser?: unknown; __lunaAskUserBatch?: unknown };

describe('基底 · 向用户提问并等待回答', () => {
  const bridges: Bridges = {};

  beforeEach(() => {
    vi.stubGlobal('window', bridges);
    setActivePinia(createPinia());
  });

  afterEach(() => {
    delete bridges.__lunaAskUser;
    delete bridges.__lunaAskUserBatch;
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  function addBook(id: string, skipAskUser: boolean) {
    const booksStore = useBooksStore();
    booksStore.books = [
      { id, title: '书', lastEdited: new Date(), createdAt: new Date(), skipAskUser } as never,
    ];
    booksStore.isLoaded = true;
  }

  it('没有提问界面时报 unavailable', async () => {
    expect(await askUserQuestion(undefined, { question: '问' })).toEqual({
      status: 'unavailable',
    });
    expect(await askUserQuestions(undefined, { questions: [{ question: '问' }] })).toEqual({
      status: 'unavailable',
    });
  });

  it('书籍设置为跳过追问时报 skipped，不弹出界面', async () => {
    addBook('book-1', true);
    const ask = vi.fn();
    bridges.__lunaAskUser = ask;
    bridges.__lunaAskUserBatch = ask;
    expect(await askUserQuestion('book-1', { question: '问' })).toEqual({ status: 'skipped' });
    expect(await askUserQuestions('book-1', { questions: [{ question: '问' }] })).toEqual({
      status: 'skipped',
    });
    expect(ask).not.toHaveBeenCalled();
  });

  it('把问题交给界面并带回回答（含用户取消）', async () => {
    addBook('book-1', false);
    const payload = { question: '问', suggested_answers: ['甲', '乙'] };
    const ask = vi.fn().mockResolvedValue({ cancelled: false, answer: '甲', selected_index: 0 });
    bridges.__lunaAskUser = ask;
    expect(await askUserQuestion('book-1', payload)).toEqual({
      status: 'answered',
      result: { cancelled: false, answer: '甲', selected_index: 0 },
    });
    expect(ask).toHaveBeenCalledWith(payload);

    ask.mockResolvedValue({ cancelled: true });
    expect(await askUserQuestion(undefined, payload)).toEqual({
      status: 'answered',
      result: { cancelled: true },
    });
  });

  it('批量提问带回各题的回答', async () => {
    const payload = { questions: [{ question: '一' }, { question: '二' }] };
    const answers = [{ question_index: 1, answer: '答' }];
    const ask = vi.fn().mockResolvedValue({ cancelled: false, answers });
    bridges.__lunaAskUserBatch = ask;
    expect(await askUserQuestions(undefined, payload)).toEqual({
      status: 'answered',
      result: { cancelled: false, answers },
    });
    expect(ask).toHaveBeenCalledWith(payload);
  });

  it('界面出错时带回原错误', async () => {
    const error = new Error('界面关闭');
    bridges.__lunaAskUser = vi.fn().mockRejectedValue(error);
    bridges.__lunaAskUserBatch = vi.fn().mockRejectedValue(error);
    expect(await askUserQuestion(undefined, { question: '问' })).toEqual({
      status: 'failed',
      error,
    });
    expect(await askUserQuestions(undefined, { questions: [{ question: '问' }] })).toEqual({
      status: 'failed',
      error,
    });
  });
});

describe('基底 · 整理工具参数里的问题（站内与导入的 ask_user / ask_user_batch 共用）', () => {
  it('问题去掉首尾空白；空白、缺失或不是对象时为 null', () => {
    expect(readUserQuestion({ question: '  这是哪一部？ ' })).toEqual({ question: '这是哪一部？' });
    expect(readUserQuestion({ question: '   ' })).toBeNull();
    expect(readUserQuestion({ question: 3 })).toBeNull();
    expect(readUserQuestion({})).toBeNull();
    expect(readUserQuestion(null)).toBeNull();
    expect(readUserQuestion('问')).toBeNull();
  });

  it('候选答案只留文字，去掉首尾空白并丢弃空白项；没有给出时不带这一项', () => {
    expect(
      readUserQuestion({ question: '问', suggested_answers: [' 甲 ', '  ', 3, '乙'] }),
    ).toEqual({ question: '问', suggested_answers: ['甲', '乙'] });
    expect(readUserQuestion({ question: '问', suggested_answers: [] })).toEqual({
      question: '问',
      suggested_answers: [],
    });
    expect(readUserQuestion({ question: '问', suggested_answers: '甲' })).toEqual({
      question: '问',
    });
  });

  it('没有候选答案时不能禁止自由输入（否则问题无法回答）', () => {
    const read = (extra: Record<string, unknown>) =>
      readUserQuestion({ question: '问', ...extra })?.allow_free_text;
    expect(read({ allow_free_text: false, suggested_answers: ['甲'] })).toBe(false);
    expect(read({ allow_free_text: true, suggested_answers: ['甲'] })).toBe(true);
    expect(read({ allow_free_text: false })).toBe(true);
    expect(read({ allow_free_text: false, suggested_answers: [' '] })).toBe(true);
    expect(read({ suggested_answers: ['甲'] })).toBeUndefined();
    expect(read({ allow_free_text: 'no', suggested_answers: ['甲'] })).toBeUndefined();
  });

  it('占位与按钮文字原样带上；长度上限只收正数并取整', () => {
    expect(
      readUserQuestion({
        question: '问',
        placeholder: '书名',
        submit_label: '提交',
        cancel_label: '跳过',
        max_length: 12.7,
        other: '不认识的字段',
      }),
    ).toEqual({
      question: '问',
      placeholder: '书名',
      submit_label: '提交',
      cancel_label: '跳过',
      max_length: 12,
    });
    expect(readUserQuestion({ question: '问', max_length: 0 })).toEqual({ question: '问' });
    expect(readUserQuestion({ question: '问', max_length: -3 })).toEqual({ question: '问' });
    expect(readUserQuestion({ question: '问', max_length: '12', placeholder: 1 })).toEqual({
      question: '问',
    });
  });

  it('一批问题与给出的先后一一对应，空白的问题为 null；不是数组时为空', () => {
    expect(
      readUserQuestions([{ question: ' 一 ' }, { question: '  ' }, null, { question: '四' }]),
    ).toEqual([{ question: '一' }, null, null, { question: '四' }]);
    expect(readUserQuestions(undefined)).toEqual([]);
    expect(readUserQuestions({ question: '一' })).toEqual([]);
  });
});

describe('基底 · 经由各自的提问方式向用户提问', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('没有提问方式时报 unavailable', async () => {
    expect(await askUserThrough({ question: '问' }, undefined)).toEqual({ status: 'unavailable' });
  });

  it('把问题交给提问方式并带回它的答复', async () => {
    const present = vi.fn().mockResolvedValue({ answer: '甲' });
    expect(await askUserThrough({ question: '问' }, present)).toEqual({
      status: 'answered',
      result: { answer: '甲' },
    });
    expect(present).toHaveBeenCalledWith({ question: '问' });
  });

  it('用户稍后才回答（问题已保存）时报 pending', async () => {
    const present = (): Promise<{ answer: string } | typeof ANSWER_PENDING> =>
      Promise.resolve(ANSWER_PENDING);
    expect(await askUserThrough({ question: '问' }, present)).toEqual({ status: 'pending' });
  });

  it('提问方式出错时带回原错误', async () => {
    const error = new Error('问题已变化');
    expect(await askUserThrough({ question: '问' }, () => Promise.reject(error))).toEqual({
      status: 'failed',
      error,
    });
  });

  it('给出书籍且书籍设置为跳过追问时报 skipped，不提问；不给书籍时不读这项设置', async () => {
    const skip = vi.spyOn(GlobalConfig, 'isSkipAskUserEnabledForBook').mockResolvedValue(true);
    const present = vi.fn().mockResolvedValue('答');
    expect(await askUserThrough('问', present, 'book-1')).toEqual({ status: 'skipped' });
    expect(present).not.toHaveBeenCalled();

    skip.mockClear();
    expect(await askUserThrough('问', present)).toEqual({ status: 'answered', result: '答' });
    expect(skip).not.toHaveBeenCalled();
  });

  it('是否跳过追问：书上打开了才是 true；提问与任务提示词看的是同一个判断', async () => {
    const book = (id: string, skipAskUser?: boolean) => ({
      id,
      title: '书',
      createdAt: new Date(0),
      lastEdited: new Date(0),
      ...(skipAskUser === undefined ? {} : { skipAskUser }),
    });
    await useBooksStore().addBook(book('skip-book', true));
    await useBooksStore().addBook(book('ask-book'));
    expect(await isAskUserSkippedForBook('skip-book')).toBe(true);
    expect(await isAskUserSkippedForBook('ask-book')).toBe(false);
    expect(await isAskUserSkippedForBook('missing')).toBe(false);

    const present = vi.fn().mockResolvedValue('答');
    expect(await askUserThrough('问', present, 'skip-book')).toEqual({ status: 'skipped' });
    expect(await askUserThrough('问', present, 'ask-book')).toEqual({
      status: 'answered',
      result: '答',
    });
  });
});

describe('基底 · 用户的回答写成给模型的结果', () => {
  it('单个问题：回答与选中的候选序号；取消时带上已有的回答', () => {
    expect(describeAnswer('问', { cancelled: false, answer: '乙', selected_index: 1 })).toEqual({
      success: true,
      question: '问',
      answer: '乙',
      selected_index: 1,
    });
    expect(describeAnswer('问', { cancelled: false, answer: '自己写的' })).toEqual({
      success: true,
      question: '问',
      answer: '自己写的',
    });
    expect(describeAnswer('问', { cancelled: true })).toEqual({
      success: false,
      cancelled: true,
      question: '问',
    });
    expect(describeAnswer('问', { cancelled: true, answer: '甲', selected_index: 0 })).toEqual({
      success: false,
      cancelled: true,
      question: '问',
      answer: '甲',
      selected_index: 0,
    });
  });

  it('一批问题：各题的回答；取消时带上已答的部分', () => {
    const answers = [
      { question_index: 0, answer: '甲', selected_index: 0 },
      { question_index: 2, answer: '丙' },
    ];
    expect(describeAnswers({ cancelled: false, answers })).toEqual({ success: true, answers });
    expect(describeAnswers({ cancelled: true, answers })).toEqual({
      success: false,
      cancelled: true,
      answers,
    });
  });
});
