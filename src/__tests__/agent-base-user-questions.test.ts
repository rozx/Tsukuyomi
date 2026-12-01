import './setup';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import { askUserQuestion, askUserQuestions } from 'src/services/agent-base/user-questions';
import { useBooksStore } from 'src/stores/books';

type Bridges = { __lunaAskUser?: unknown; __lunaAskUserBatch?: unknown };

describe('基底 · 向用户提问并等待回答', () => {
  const bridges = window as unknown as Bridges;

  beforeEach(() => {
    setActivePinia(createPinia());
  });

  afterEach(() => {
    delete bridges.__lunaAskUser;
    delete bridges.__lunaAskUserBatch;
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
