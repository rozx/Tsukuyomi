import './setup';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Chapter, Novel, Paragraph } from 'src/models/novel';
import {
  findChapterInBook,
  loadChapterParagraphs,
  refreshBookKeepingOpenChapter,
} from 'src/services/agent-base/book-access';
import {
  paginate,
  parseLimit,
  parseNonNegativeInt,
  readTrimmedString,
} from 'src/services/agent-base/tool-args';
import { buildTranslationEdit } from 'src/services/agent-base/translation-edit';
import { ChapterContentService } from 'src/services/chapter-content-service';
import { useBooksStore } from 'src/stores/books';
import { useContextStore } from 'src/stores/context';

const now = new Date(0);
const paragraph = (id: string, text: string, translation?: string): Paragraph =>
  translation === undefined
    ? { id, text, selectedTranslationId: '', translations: [] }
    : {
        id,
        text,
        selectedTranslationId: `tr-${id}`,
        translations: [{ id: `tr-${id}`, translation, aiModelId: 'old', language: 'zh-CN' }],
      };
const chapter = (id: string, content?: Paragraph[]): Chapter => ({
  id,
  title: { original: id, translation: { id: `t-${id}`, translation: '', aiModelId: '' } },
  ...(content ? { content, contentLoaded: true } : {}),
  createdAt: now,
  lastEdited: now,
});

describe('基底 · 读取工具参数（站内工具与外部 Agent 工具共用）', () => {
  it('文字：不是字符串时为空，去掉首尾空白', () => {
    expect(readTrimmedString('  a b ')).toBe('a b');
    expect(readTrimmedString(3)).toBe('');
    expect(readTrimmedString(undefined)).toBe('');
  });

  it('非负整数：缺省、非法、负数用默认值，小数截断', () => {
    expect(parseNonNegativeInt(undefined, 7)).toBe(7);
    expect(parseNonNegativeInt(null, 7)).toBe(7);
    expect(parseNonNegativeInt('abc', 7)).toBe(7);
    expect(parseNonNegativeInt(-1, 7)).toBe(7);
    expect(parseNonNegativeInt('12', 7)).toBe(12);
    expect(parseNonNegativeInt(3.9, 7)).toBe(3);
    expect(parseNonNegativeInt(0, 7)).toBe(0);
  });

  it('条数上限：限制在 1..max 之间', () => {
    expect(parseLimit(undefined, 20, 100)).toBe(20);
    expect(parseLimit(0, 20, 100)).toBe(1);
    expect(parseLimit(500, 20, 100)).toBe(100);
    expect(parseLimit(-5, 20, 100)).toBe(20);
  });

  it('分页：给出这一页、总数与下一页的起点；不传 limit 且默认不限时返回全部', () => {
    const items = [1, 2, 3, 4, 5];
    expect(paginate(items, { limit: 2, offset: 1 }, { defaultLimit: 3, maxLimit: 10 })).toEqual({
      page: [2, 3],
      total: 5,
      has_more: true,
      next_offset: 3,
    });
    expect(paginate(items, {}, { defaultLimit: 3, maxLimit: 10 }).page).toEqual([1, 2, 3]);
    expect(paginate(items, {}, { defaultLimit: null, maxLimit: 2 })).toEqual({
      page: items,
      total: 5,
      has_more: false,
      next_offset: null,
    });
    expect(paginate(items, { offset: 9 }, { defaultLimit: 3, maxLimit: 10 }).page).toEqual([]);
  });
});

describe('基底 · 读书里的章节与正文、写入后刷新（站内工具与外部 Agent 工具共用）', () => {
  const book: Pick<Novel, 'volumes'> = {
    volumes: [
      { id: 'v1', title: '', chapters: [chapter('c1', [paragraph('p1', '一')])] },
      { id: 'v2', title: '', chapters: [chapter('c2')] },
    ],
  };

  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it('按章节 ID 找章节：跨卷查找，找不到为 null', () => {
    expect(findChapterInBook(book, 'c2')?.id).toBe('c2');
    expect(findChapterInBook(book, 'missing')).toBeNull();
    expect(findChapterInBook({ volumes: undefined }, 'c1')).toBeNull();
  });

  it('读取正文：在内存里的直接用，否则从存储读；存储里也没有时为空', async () => {
    const load = vi
      .spyOn(ChapterContentService, 'loadChapterContent')
      .mockResolvedValueOnce([paragraph('p2', '二')])
      .mockResolvedValueOnce(undefined);
    expect((await loadChapterParagraphs(chapter('c1', [paragraph('p1', '一')])))[0]?.id).toBe('p1');
    expect(load).not.toHaveBeenCalled();
    expect((await loadChapterParagraphs(chapter('c2')))[0]?.id).toBe('p2');
    expect(await loadChapterParagraphs(chapter('c3'))).toEqual([]);
  });

  it('写入后刷新：用户正打开这本书的某一章时保持该章已加载，否则不带章节', async () => {
    const refresh = vi
      .spyOn(useBooksStore(), 'refreshBookFromStorage')
      .mockResolvedValue(undefined);
    const context = useContextStore();
    context.setContext({ currentBookId: 'book-1', currentChapterId: 'c-open' });
    await refreshBookKeepingOpenChapter('book-1');
    expect(refresh).toHaveBeenLastCalledWith('book-1', 'c-open');
    // 打开的是另一本书：不带章节
    await refreshBookKeepingOpenChapter('book-2');
    expect(refresh).toHaveBeenLastCalledWith('book-2', undefined);
  });
});

describe('基底 · 构造写入译文的修改（提交译文与批量替换共用）', () => {
  const options = { language: 'zh-CN' as const, modelId: 'model-x' };

  it('append：追加为新版本并选用，记在给定的模型名下', () => {
    const edit = buildTranslationEdit(paragraph('p1', '原文', '旧译'), '新译', {
      ...options,
      mode: 'append',
    });
    expect(edit).toMatchObject({
      type: 'append',
      paragraphId: 'p1',
      originalText: '原文',
      selectNew: true,
      translation: { translation: '新译', aiModelId: 'model-x', language: 'zh-CN' },
    });
  });

  it('overwrite：就地改写当前选用的版本；可要求选用的版本没变', () => {
    const target = paragraph('p1', '原文', '旧译');
    expect(buildTranslationEdit(target, '新译', { ...options, mode: 'overwrite' })).toEqual({
      type: 'update',
      paragraphId: 'p1',
      originalText: '原文',
      translationId: 'tr-p1',
      text: '新译',
    });
    expect(
      buildTranslationEdit(target, '新译', { ...options, mode: 'overwrite', guardSelection: true }),
    ).toMatchObject({ type: 'update', expectedSelectedTranslationId: 'tr-p1' });
  });

  it('overwrite 但这一段还没有选用的译文：改为追加', () => {
    const edit = buildTranslationEdit(paragraph('p1', '原文'), '新译', {
      ...options,
      mode: 'overwrite',
    });
    expect(edit.type).toBe('append');
  });
});
