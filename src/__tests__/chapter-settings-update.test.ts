/**
 * 翻译设置表单（书籍级设置保存链路）回归测试：表单状态与保存 payload 的映射，
 * 以及「payload 是否带章节指令」的判断。按字段存在性只写给出的项由基底的
 * saveBookTranslationSettings 负责（见 agent-base-book-info.test.ts）。
 */
import { describe, expect, it } from 'vitest';
import {
  bookToFormState,
  formStateToPayload,
  hasChapterInstructionPayload,
} from 'src/composables/book-details/chapter-settings-update';
import type { Novel } from 'src/models/novel';
import { DEFAULT_TASK_CHUNK_SIZE } from 'src/services/agent-base/chunk/chunk-formatter';

describe('bookToFormState / formStateToPayload（表单状态映射）', () => {
  it('book 为 null 时回退默认状态', () => {
    expect(bookToFormState(null)).toEqual({
      targetLanguage: 'zh-CN',
      filterIndents: false,
      normalizeSymbolsOnDisplay: false,
      normalizeTitleOnDisplay: false,
      translationChunkSize: DEFAULT_TASK_CHUNK_SIZE,
      skipAskUser: false,
      enableOriginalTextValidation: false,
      translationModelOverride: null,
      proofreadingModelOverride: null,
      translationInstructions: '',
      polishInstructions: '',
      proofreadingInstructions: '',
    });
  });

  it('目标语言：没有书时默认简中，书上的目标语言带进保存 payload', () => {
    expect(bookToFormState(null).targetLanguage).toBe('zh-CN');
    const state = bookToFormState({ id: 'book', targetLanguage: 'zh-TW' } as Novel);
    expect(formStateToPayload(state).targetLanguage).toBe('zh-TW');
  });

  it('旧数据缺省字段按默认语义映射（preserveIndents 缺省 = 保留缩进）', () => {
    const state = bookToFormState({ id: 'b', title: 't' } as Novel);
    expect(state.filterIndents).toBe(false);
    expect(state.translationModelOverride).toBeNull();
    expect(state.proofreadingModelOverride).toBeNull();
  });

  it('book 字段完整时逐项映射，且与 formStateToPayload 互为往返', () => {
    const book = {
      id: 'b',
      title: 't',
      preserveIndents: false,
      normalizeSymbolsOnDisplay: true,
      normalizeTitleOnDisplay: true,
      translationChunkSize: DEFAULT_TASK_CHUNK_SIZE,
      skipAskUser: true,
      enableOriginalTextValidation: true,
      taskModelOverrides: { translation: 'model-a', proofreading: null },
      translationInstructions: '  保留「」  ',
      proofreadingInstructions: '校对',
    } as Novel;
    const state = bookToFormState(book);
    expect(state.filterIndents).toBe(true);
    expect(state.translationModelOverride).toBe('model-a');
    expect(formStateToPayload(state)).toEqual({
      targetLanguage: 'zh-CN',
      preserveIndents: false,
      normalizeSymbolsOnDisplay: true,
      normalizeTitleOnDisplay: true,
      translationChunkSize: DEFAULT_TASK_CHUNK_SIZE,
      skipAskUser: true,
      enableOriginalTextValidation: true,
      taskModelOverrides: { translation: 'model-a', proofreading: null },
      bookInstructions: { translation: '保留「」', polish: '', proofreading: '校对' },
    });
  });
});

describe('hasChapterInstructionPayload（仅书籍级保存不得重置章节指令）', () => {
  it('payload 只含书籍级字段时为 false', () => {
    expect(hasChapterInstructionPayload({ skipAskUser: true })).toBe(false);
    expect(hasChapterInstructionPayload({})).toBe(false);
  });

  it('书籍级指令不算章节指令 payload', () => {
    expect(
      hasChapterInstructionPayload({
        bookInstructions: { translation: 'x', polish: '', proofreading: '' },
      }),
    ).toBe(false);
  });

  it('payload 携带任一章节指令字段（含空串）时为 true', () => {
    expect(hasChapterInstructionPayload({ translationInstructions: 'x' })).toBe(true);
    expect(hasChapterInstructionPayload({ polishInstructions: '' })).toBe(true);
    expect(hasChapterInstructionPayload({ proofreadingInstructions: '' })).toBe(true);
  });
});
