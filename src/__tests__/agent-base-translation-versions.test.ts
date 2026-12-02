import './setup';
import { cloneDeep } from 'lodash';
import { createPinia, setActivePinia } from 'pinia';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AIModel } from 'src/services/ai/types/ai-model';
import type { Chapter, Novel, Paragraph, Translation } from 'src/models/novel';
import {
  addTranslationVersion,
  countTranslationVersions,
  listTranslationVersions,
  removeTranslationVersion,
  restoreChapterTranslations,
  restoreTranslationVersions,
  selectTranslationVersion,
  updateTranslationVersion,
} from 'src/services/agent-base/translation/translation-versions';
import { BookService } from 'src/services/book-service';
import { getLanguageTranslation } from 'src/services/localization/selection';
import { useAIModelsStore } from 'src/stores/ai-models';
import { useBooksStore } from 'src/stores/books';
import { useContextStore } from 'src/stores/context';

/**
 * 段落的译文版本（列出、追加、改写、选用、删除，以及撤销时的恢复）只在基底写一次，
 * 站内工具（get_translation_history、add_translation、update_translation、
 * select_translation、remove_translation 与聊天里的撤销）经由这里。
 */

const BOOK_ID = 'book-versions-1';
const now = new Date(0);

function version(id: string, translation: string, language?: Translation['language']) {
  return { id, translation, aiModelId: 'model-1', ...(language ? { language } : {}) };
}

function paragraph(id: string, text: string, translations: Translation[] = []): Paragraph {
  return { id, text, selectedTranslationId: translations[0]?.id ?? '', translations };
}

function chapter(id: string, content: Paragraph[]): Chapter {
  return {
    id,
    title: { original: id, translation: { id: `t-${id}`, translation: '', aiModelId: '' } },
    content,
    contentLoaded: true,
    createdAt: now,
    lastEdited: now,
  };
}

function createBook(overrides: Partial<Novel> = {}): Novel {
  return {
    id: BOOK_ID,
    title: '译文版本测试书',
    targetLanguage: 'zh-CN',
    createdAt: now,
    lastEdited: now,
    volumes: [
      {
        id: 'v1',
        title: 'v1',
        chapters: [
          chapter('c1', [
            paragraph('p1', '月が綺麗ですね。', [
              version('t1', '月色真美。', 'zh-CN'),
              version('t2', '今晚月色真美。', 'zh-CN'),
              version('t3', 'The moon is beautiful.', 'en-US'),
            ]),
            paragraph('p2', '風が吹いた。'),
            paragraph('p3', '   '),
          ]),
          chapter('c2', [paragraph('p4', '雨だ。', [version('t4', '下雨了。', 'zh-CN')])]),
        ],
      },
    ],
    ...overrides,
  };
}

function model(id: string, name: string, overrides: Partial<AIModel> = {}): AIModel {
  const enabled = { enabled: true, temperature: 0.7 };
  return {
    id,
    name,
    provider: 'openai',
    model: id,
    enabled: true,
    apiKey: '',
    baseUrl: '',
    temperature: 0.7,
    maxInputTokens: 10000,
    maxOutputTokens: 1000,
    limitsSource: 'manual',
    lastEdited: now,
    isDefault: {
      translation: enabled,
      proofreading: enabled,
      termsTranslation: enabled,
      assistant: enabled,
    },
    ...overrides,
  } as AIModel;
}

/** 存储里的段落（已提交的状态） */
async function stored(paragraphId: string): Promise<Paragraph> {
  const book = (await BookService.getBookById(BOOK_ID, true))!;
  return book
    .volumes!.flatMap((item) => item.chapters ?? [])
    .flatMap((item) => item.content ?? [])
    .find((item) => item.id === paragraphId)!;
}

const texts = (item: Paragraph, language: Translation['language'] = 'zh-CN') =>
  item.translations
    .filter((value) => value.language === language)
    .map((value) => value.translation);

async function setUp(bookOverrides: Partial<Novel> = {}, models = [model('model-1', '模型一')]) {
  setActivePinia(createPinia());
  useAIModelsStore().models = models;
  await useBooksStore().loadBooks();
  await useBooksStore().addBook(createBook(bookOverrides));
}

describe('基底 · 段落的译文版本', () => {
  beforeEach(() => setUp());

  describe('列出版本', () => {
    it('只列目标语言的版本，带上模型名称与是否选用', async () => {
      expect(listTranslationVersions(await stored('p1'), 'zh-CN')).toEqual([
        {
          translation: expect.objectContaining({ id: 't1' }),
          modelName: '模型一',
          isSelected: true,
        },
        {
          translation: expect.objectContaining({ id: 't2' }),
          modelName: '模型一',
          isSelected: false,
        },
      ]);
      expect(
        listTranslationVersions(await stored('p1'), 'en-US').map((item) => item.translation.id),
      ).toEqual(['t3']);
    });

    it('模型已不存在时名称为 undefined；没有版本时为空', async () => {
      useAIModelsStore().models = [];
      expect(listTranslationVersions(await stored('p4'), 'zh-CN')).toEqual([
        {
          translation: expect.objectContaining({ id: 't4' }),
          modelName: undefined,
          isSelected: true,
        },
      ]);
      expect(listTranslationVersions(await stored('p2'), 'zh-CN')).toEqual([]);
    });

    it('旧数据里没有标语言的版本算简体中文', () => {
      const legacy = paragraph('p', '原文', [version('t', '译文')]);
      expect(listTranslationVersions(legacy, 'zh-CN')).toHaveLength(1);
      expect(listTranslationVersions(legacy, 'en-US')).toEqual([]);
    });
  });

  describe('数版本', () => {
    it('只数目标语言的版本；没有标语言的旧版本算简体中文；没有版本时为 0', () => {
      const mixed = paragraph('p', '原文', [
        version('a', '甲', 'zh-CN'),
        version('b', '乙'),
        version('c', 'C', 'en-US'),
      ]);
      expect(countTranslationVersions(mixed, 'zh-CN')).toBe(2);
      expect(countTranslationVersions(mixed, 'en-US')).toBe(1);
      expect(countTranslationVersions(mixed, 'zh-TW')).toBe(0);
      expect(countTranslationVersions(paragraph('q', '原文'), 'zh-CN')).toBe(0);
      expect(
        countTranslationVersions({ id: 'r', text: '原文' } as unknown as Paragraph, 'zh-CN'),
      ).toBe(0);
    });
  });

  describe('改写一个版本', () => {
    it('就地改写并保存，返回改之前的版本（副本）与所在章节', async () => {
      const result = await updateTranslationVersion(BOOK_ID, 'zh-CN', {
        paragraphId: 'p1',
        translationId: 't2',
        text: '今夜月色很美。',
      });
      if (!result.ok) throw new Error(result.code);
      expect(result).toMatchObject({
        chapterId: 'c1',
        originalText: '月が綺麗ですね。',
        previous: { id: 't2', translation: '今晚月色真美。' },
      });
      expect(texts(await stored('p1'))).toEqual(['月色真美。', '今夜月色很美。']);
      // 选用的版本与其他语言不动
      expect(getLanguageTranslation(await stored('p1'), 'zh-CN')?.id).toBe('t1');
      expect(texts(await stored('p1'), 'en-US')).toEqual(['The moon is beautiful.']);
    });

    it('写入后书库里的这本书跟着更新', async () => {
      await updateTranslationVersion(BOOK_ID, 'zh-CN', {
        paragraphId: 'p4',
        translationId: 't4',
        text: '下雨啦。',
      });
      const found = await BookService.getBookById(BOOK_ID, true);
      expect(found?.volumes?.[0]?.chapters?.[1]?.content?.[0]?.translations[0]?.translation).toBe(
        '下雨啦。',
      );
      expect(useBooksStore().getBookById(BOOK_ID)?.lastEdited).toBeDefined();
    });

    it('一次修改只写一次存储、只刷新一次书库', async () => {
      const write = vi.spyOn(BookService, 'editParagraphTranslations');
      const refresh = vi.spyOn(useBooksStore(), 'refreshBookFromStorage');
      await updateTranslationVersion(BOOK_ID, 'zh-CN', {
        paragraphId: 'p4',
        translationId: 't4',
        text: '下雨啦。',
      });
      expect(write).toHaveBeenCalledTimes(1);
      expect(refresh).toHaveBeenCalledTimes(1);
    });

    it('改的不是界面打开着的那一章：写入后书库里留的仍是打开的那一章', async () => {
      useContextStore().setCurrentBook(BOOK_ID);
      useContextStore().setCurrentChapter('c1');
      const result = await updateTranslationVersion(BOOK_ID, 'zh-CN', {
        paragraphId: 'p4',
        translationId: 't4',
        text: '下雨啦。',
      });
      expect(result.ok && result.paragraphs[0]!.translations[0]!.translation).toBe('下雨啦。');
      const [first, second] = useBooksStore().getBookById(BOOK_ID)!.volumes![0]!.chapters!;
      expect(first!.content?.map((item) => item.id)).toEqual(['p1', 'p2', 'p3']);
      expect(second!.content).toBeUndefined();
    });

    it('空段落、没有任何版本、版本不存在、版本属于另一种语言时拒绝，不写入', async () => {
      const update = (paragraphId: string, translationId: string, language = 'zh-CN' as const) =>
        updateTranslationVersion(BOOK_ID, language, { paragraphId, translationId, text: '新' });
      expect(await update('p3', 't1')).toEqual({ ok: false, code: 'PARAGRAPH_EMPTY' });
      expect(await update('p2', 't1')).toEqual({ ok: false, code: 'TRANSLATION_HISTORY_EMPTY' });
      expect(await update('p1', 'nope')).toEqual({ ok: false, code: 'TRANSLATION_NOT_FOUND' });
      expect(await update('p1', 't3')).toEqual({
        ok: false,
        code: 'TRANSLATION_LANGUAGE_MISMATCH',
      });
      expect(texts(await stored('p1'))).toEqual(['月色真美。', '今晚月色真美。']);
    });

    it('书不在书库里、段落不存在时只给原因', async () => {
      const edit = { paragraphId: 'p1', translationId: 't1', text: '新' };
      expect(await updateTranslationVersion('missing', 'zh-CN', edit)).toEqual({
        ok: false,
        code: 'BOOK_NOT_FOUND',
      });
      expect(
        await updateTranslationVersion(BOOK_ID, 'zh-CN', { ...edit, paragraphId: 'nope' }),
      ).toEqual({ ok: false, code: 'PARAGRAPH_NOT_FOUND' });
    });
  });

  describe('选用一个版本', () => {
    it('改选并保存，返回原先选用的版本 ID 与新选用的版本', async () => {
      const result = await selectTranslationVersion(BOOK_ID, 'zh-CN', {
        paragraphId: 'p1',
        translationId: 't2',
      });
      if (!result.ok) throw new Error(result.code);
      expect(result).toMatchObject({
        chapterId: 'c1',
        previousSelectedId: 't1',
        translation: { id: 't2', translation: '今晚月色真美。' },
      });
      expect(getLanguageTranslation(await stored('p1'), 'zh-CN')?.id).toBe('t2');
    });

    it('没有任何版本、版本不存在、版本属于另一种语言时拒绝', async () => {
      const select = (paragraphId: string, translationId: string) =>
        selectTranslationVersion(BOOK_ID, 'zh-CN', { paragraphId, translationId });
      expect(await select('p2', 't1')).toEqual({ ok: false, code: 'TRANSLATION_HISTORY_EMPTY' });
      expect(await select('p1', 'nope')).toEqual({ ok: false, code: 'TRANSLATION_NOT_FOUND' });
      expect(await select('p1', 't3')).toEqual({
        ok: false,
        code: 'TRANSLATION_LANGUAGE_MISMATCH',
      });
      expect(await select('nope', 't1')).toEqual({ ok: false, code: 'PARAGRAPH_NOT_FOUND' });
      expect(getLanguageTranslation(await stored('p1'), 'zh-CN')?.id).toBe('t1');
    });
  });

  describe('追加一个版本', () => {
    it('追加并选用：记在给出的模型名下，返回保存后的版本、模型与该语言的版本数', async () => {
      await setUp({}, [model('model-1', '模型一'), model('model-2', '模型二')]);
      const result = await addTranslationVersion(BOOK_ID, 'zh-CN', {
        paragraphId: 'p1',
        text: '月亮真美啊。',
        modelId: 'model-2',
        select: true,
      });
      if (!result.ok) throw new Error(result.code);
      expect(result).toMatchObject({
        translation: { translation: '月亮真美啊。', aiModelId: 'model-2', language: 'zh-CN' },
        model: { id: 'model-2', name: '模型二' },
        isSelected: true,
        total: 3,
      });
      expect(['t1', 't2', 't3']).not.toContain(result.translation.id);
      const saved = await stored('p1');
      expect(texts(saved)).toEqual(['月色真美。', '今晚月色真美。', '月亮真美啊。']);
      expect(getLanguageTranslation(saved, 'zh-CN')?.id).toBe(result.translation.id);
    });

    it('不选用时保留原先选用的版本', async () => {
      const result = await addTranslationVersion(BOOK_ID, 'zh-CN', {
        paragraphId: 'p1',
        text: '月亮真美啊。',
        select: false,
      });
      expect(result).toMatchObject({ ok: true, isSelected: false, total: 3 });
      expect(getLanguageTranslation(await stored('p1'), 'zh-CN')?.id).toBe('t1');
    });

    it('没有给模型：沿用段落第一个版本的模型；段落还没有版本时用翻译任务的模型', async () => {
      await setUp({}, [model('model-1', '模型一'), model('model-9', '默认', { enabled: false })]);
      expect(
        await addTranslationVersion(BOOK_ID, 'zh-CN', {
          paragraphId: 'p1',
          text: '甲',
          select: true,
        }),
      ).toMatchObject({ ok: true, model: { id: 'model-1' } });
      expect(
        await addTranslationVersion(BOOK_ID, 'zh-CN', {
          paragraphId: 'p2',
          text: '起风了。',
          select: true,
        }),
      ).toMatchObject({ ok: true, model: { id: 'model-1' }, isSelected: true, total: 1 });
    });

    it('翻译任务的模型尊重本书的覆盖', async () => {
      await setUp({ taskModelOverrides: { translation: 'model-2' } }, [
        model('model-1', '模型一'),
        model('model-2', '模型二'),
      ]);
      expect(
        await addTranslationVersion(BOOK_ID, 'zh-CN', {
          paragraphId: 'p2',
          text: '起风了。',
          select: true,
        }),
      ).toMatchObject({ ok: true, model: { id: 'model-2', name: '模型二' } });
    });

    it('没有可用的模型、给出的模型不存在、空段落时拒绝，不写入', async () => {
      const add = (paragraphId: string, modelId?: string) =>
        addTranslationVersion(BOOK_ID, 'zh-CN', {
          paragraphId,
          text: '新',
          select: true,
          ...(modelId ? { modelId } : {}),
        });
      expect(await add('p1', 'ghost')).toEqual({
        ok: false,
        code: 'AI_MODEL_NOT_FOUND',
        id: 'ghost',
      });
      expect(await add('p3')).toEqual({ ok: false, code: 'PARAGRAPH_EMPTY' });
      expect(await add('nope')).toEqual({ ok: false, code: 'PARAGRAPH_NOT_FOUND' });
      useAIModelsStore().models = [];
      expect(await add('p2')).toEqual({ ok: false, code: 'AI_MODEL_REQUIRED' });
      expect(texts(await stored('p1'))).toHaveLength(2);
      expect(texts(await stored('p2'))).toHaveLength(0);
    });
  });

  describe('删除一个版本', () => {
    it('删掉选用的版本：返回被删的版本、原先是否选用、删后选用的版本与剩余数量', async () => {
      const result = await removeTranslationVersion(BOOK_ID, 'zh-CN', {
        paragraphId: 'p1',
        translationId: 't1',
      });
      if (!result.ok) throw new Error(result.code);
      const saved = await stored('p1');
      expect(result).toMatchObject({
        removed: { id: 't1', translation: '月色真美。' },
        wasSelected: true,
        newSelectedId: getLanguageTranslation(saved, 'zh-CN')?.id ?? null,
        remaining: 1,
      });
      expect(texts(saved)).toEqual(['今晚月色真美。']);
      expect(texts(saved, 'en-US')).toEqual(['The moon is beautiful.']);
    });

    it('删掉没有选用的版本：选用的版本不变', async () => {
      const result = await removeTranslationVersion(BOOK_ID, 'zh-CN', {
        paragraphId: 'p1',
        translationId: 't2',
      });
      expect(result).toMatchObject({ ok: true, wasSelected: false, newSelectedId: 't1' });
    });

    it('没有任何版本、版本不存在、版本属于另一种语言时拒绝', async () => {
      const remove = (paragraphId: string, translationId: string) =>
        removeTranslationVersion(BOOK_ID, 'zh-CN', { paragraphId, translationId });
      expect(await remove('p2', 't1')).toEqual({ ok: false, code: 'TRANSLATION_HISTORY_EMPTY' });
      expect(await remove('p1', 'nope')).toEqual({ ok: false, code: 'TRANSLATION_NOT_FOUND' });
      expect(await remove('p1', 't3')).toEqual({
        ok: false,
        code: 'TRANSLATION_LANGUAGE_MISMATCH',
      });
      expect(texts(await stored('p1'))).toHaveLength(2);
    });
  });

  describe('撤销时恢复版本', () => {
    it('把各段的版本改回原来的文字，可同时恢复原先选用的版本；一章只写一次', async () => {
      await updateTranslationVersion(BOOK_ID, 'zh-CN', {
        paragraphId: 'p1',
        translationId: 't1',
        text: '改过的一。',
      });
      await selectTranslationVersion(BOOK_ID, 'zh-CN', { paragraphId: 'p1', translationId: 't2' });
      await updateTranslationVersion(BOOK_ID, 'zh-CN', {
        paragraphId: 'p4',
        translationId: 't4',
        text: '改过的四。',
      });

      await restoreTranslationVersions(BOOK_ID, 'zh-CN', [
        {
          paragraphId: 'p1',
          chapterId: 'c1',
          originalText: '月が綺麗ですね。',
          translations: [version('t1', '月色真美。', 'zh-CN')],
          selectedId: 't1',
        },
        {
          paragraphId: 'p4',
          chapterId: 'c2',
          originalText: '雨だ。',
          translations: [version('t4', '下雨了。', 'zh-CN')],
        },
      ]);

      expect(texts(await stored('p1'))).toEqual(['月色真美。', '今晚月色真美。']);
      expect(getLanguageTranslation(await stored('p1'), 'zh-CN')?.id).toBe('t1');
      expect(texts(await stored('p4'))).toEqual(['下雨了。']);
    });

    it('没有给所在章节与原文时自己去找', async () => {
      await updateTranslationVersion(BOOK_ID, 'zh-CN', {
        paragraphId: 'p4',
        translationId: 't4',
        text: '改过的四。',
      });
      await restoreTranslationVersions(BOOK_ID, 'zh-CN', [
        { paragraphId: 'p4', translations: [version('t4', '下雨了。', 'zh-CN')] },
      ]);
      expect(texts(await stored('p4'))).toEqual(['下雨了。']);
    });

    it('只给了所在章节时从该章正文里取原文', async () => {
      await updateTranslationVersion(BOOK_ID, 'zh-CN', {
        paragraphId: 'p4',
        translationId: 't4',
        text: '改过的四。',
      });
      await restoreTranslationVersions(BOOK_ID, 'zh-CN', [
        { paragraphId: 'p4', chapterId: 'c2', translations: [version('t4', '下雨了。', 'zh-CN')] },
      ]);
      expect(texts(await stored('p4'))).toEqual(['下雨了。']);
    });

    it('书或段落已经不在时报错，不写入', async () => {
      const row = { paragraphId: 'p4', translations: [version('t4', '下雨了。', 'zh-CN')] };
      await expect(restoreTranslationVersions('missing', 'zh-CN', [row])).rejects.toThrow(
        'BOOK_MISSING',
      );
      await expect(
        restoreTranslationVersions(BOOK_ID, 'zh-CN', [{ ...row, paragraphId: 'nope' }]),
      ).rejects.toThrow('PARAGRAPH_NOT_FOUND');
      await expect(
        restoreTranslationVersions(BOOK_ID, 'zh-CN', [
          { ...row, paragraphId: 'nope', chapterId: 'c2' },
        ]),
      ).rejects.toThrow('PARAGRAPH_NOT_FOUND');
    });
  });

  describe('界面上的编辑（已经知道段落在哪一章、看到的原文是什么）', () => {
    beforeEach(() => setUp());

    it('带回写入之后这一章的全部段落', async () => {
      const result = await updateTranslationVersion(
        BOOK_ID,
        'zh-CN',
        { paragraphId: 'p1', translationId: 't1', text: '月亮真美。' },
        {
          chapterId: 'c1',
          expectedOriginalText: '月が綺麗ですね。',
          expectedBookLanguage: 'zh-CN',
        },
      );
      if (!result.ok) throw new Error(result.code);
      expect(result.paragraphs.map((item) => item.id)).toEqual(['p1', 'p2', 'p3']);
      expect(texts(result.paragraphs[0]!)).toEqual(['月亮真美。', '今晚月色真美。']);

      const selected = await selectTranslationVersion(
        BOOK_ID,
        'zh-CN',
        { paragraphId: 'p1', translationId: 't2' },
        { chapterId: 'c1' },
      );
      if (!selected.ok) throw new Error(selected.code);
      expect(getLanguageTranslation(selected.paragraphs[0]!, 'zh-CN')?.id).toBe('t2');
    });

    it('给了章节时只在这一章里找段落：章节不在书里、段落不在这一章都算找不到段落', async () => {
      const edit = { paragraphId: 'p1', translationId: 't1', text: '新' };
      expect(await updateTranslationVersion(BOOK_ID, 'zh-CN', edit, { chapterId: 'c2' })).toEqual({
        ok: false,
        code: 'PARAGRAPH_NOT_FOUND',
      });
      expect(await updateTranslationVersion(BOOK_ID, 'zh-CN', edit, { chapterId: 'nope' })).toEqual(
        {
          ok: false,
          code: 'PARAGRAPH_NOT_FOUND',
        },
      );
      expect(texts(await stored('p1'))).toEqual(['月色真美。', '今晚月色真美。']);
    });

    it('看到的原文与段落现在的原文不同、书的目标语言已经改掉时拒绝写入', async () => {
      const edit = { paragraphId: 'p1', translationId: 't1', text: '新' };
      await expect(
        updateTranslationVersion(BOOK_ID, 'zh-CN', edit, {
          chapterId: 'c1',
          expectedOriginalText: '改之前看到的原文',
        }),
      ).rejects.toThrow('PARAGRAPH_SOURCE_CHANGED');
      await expect(
        selectTranslationVersion(
          BOOK_ID,
          'zh-CN',
          { paragraphId: 'p1', translationId: 't2' },
          { chapterId: 'c1', expectedBookLanguage: 'en-US' },
        ),
      ).rejects.toThrow('BOOK_TARGET_LANGUAGE_CHANGED');
      expect(texts(await stored('p1'))).toEqual(['月色真美。', '今晚月色真美。']);
      expect(getLanguageTranslation(await stored('p1'), 'zh-CN')?.id).toBe('t1');
    });
  });

  describe('把一章的译文恢复成快照里的样子（界面的撤销 / 重做）', () => {
    beforeEach(() => setUp());

    it('目标语言的版本与选用恢复原样，其他语言不动；带回刷新后的书', async () => {
      const snapshot = cloneDeep(useBooksStore().getBookById(BOOK_ID)!);
      await updateTranslationVersion(BOOK_ID, 'zh-CN', {
        paragraphId: 'p1',
        translationId: 't1',
        text: '改过的译文',
      });
      await selectTranslationVersion(BOOK_ID, 'zh-CN', { paragraphId: 'p1', translationId: 't2' });
      await updateTranslationVersion(BOOK_ID, 'en-US', {
        paragraphId: 'p1',
        translationId: 't3',
        text: 'Edited English.',
      });

      const current = await restoreChapterTranslations(snapshot, 'c1', 'zh-CN');
      expect(current?.id).toBe(BOOK_ID);
      expect(texts(await stored('p1'))).toEqual(['月色真美。', '今晚月色真美。']);
      expect(getLanguageTranslation(await stored('p1'), 'zh-CN')?.id).toBe('t1');
      expect(texts(await stored('p1'), 'en-US')).toEqual(['Edited English.']);
      // 这一章的正文留在书库里，界面可以直接换上
      const chapterInLibrary = current?.volumes?.[0]?.chapters?.find((item) => item.id === 'c1');
      expect(chapterInLibrary?.content?.length).toBe(3);
    });

    it('快照里没有这一章的正文时报错，不写入', async () => {
      const snapshot = cloneDeep(useBooksStore().getBookById(BOOK_ID)!);
      snapshot.volumes![0]!.chapters![0]!.content = undefined;
      await expect(restoreChapterTranslations(snapshot, 'c1', 'zh-CN')).rejects.toThrow(
        'UNDO_CHAPTER_CONTENT_MISSING',
      );
    });
  });
});
