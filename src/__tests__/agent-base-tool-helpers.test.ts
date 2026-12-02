import './setup';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Chapter, Novel, Paragraph } from 'src/models/novel';
import {
  findChapterInBook,
  loadChapterParagraphs,
  refreshBookKeepingOpenChapter,
} from 'src/services/agent-base/library/book-access';
import {
  findToolArgumentIssue,
  paginate,
  parseLimit,
  parseNonNegativeInt,
  readTrimmedString,
} from 'src/services/agent-base/tooling/tool-args';
import { buildTranslationEdit } from 'src/services/agent-base/translation/translation-edit';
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

describe('基底 · 按工具的参数定义校验参数', () => {
  const schema = {
    type: 'object',
    properties: {
      name: { type: 'string' },
      mode: { type: 'string', enum: ['fast', 'full'] },
      count: { type: 'integer', minimum: 1, maximum: 5 },
      ratio: { type: 'number' },
      flag: { type: 'boolean' },
      target: { type: ['string', 'null'] },
      ids: { type: 'array', minItems: 1, maxItems: 2, items: { type: 'string' } },
      scope: {
        type: 'object',
        properties: {
          chapters: {
            type: 'array',
            items: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
          },
        },
        required: ['chapters'],
      },
      free: { type: 'object' },
    },
    required: ['name'],
  };
  const issue = (value: unknown, path?: string) => findToolArgumentIssue(schema, value, path);

  it('合规的参数没有问题', () => {
    expect(
      issue({
        name: '书',
        mode: 'full',
        count: 5,
        ratio: 0.5,
        flag: false,
        target: null,
        ids: ['a', 'b'],
        scope: { chapters: [{ id: 'c1' }] },
        free: { anything: 1 },
      }),
    ).toBeNull();
  });

  it('类型：整数须为安全整数，数字须有限，对象不含数组与 null，可以列出多种类型', () => {
    expect(issue('书')).toEqual({ reason: 'TYPE', path: '', types: ['object'] });
    expect(issue([])).toEqual({ reason: 'TYPE', path: '', types: ['object'] });
    expect(issue({ name: 3 })).toEqual({ reason: 'TYPE', path: 'name', types: ['string'] });
    expect(issue({ name: '书', count: 1.5 })).toMatchObject({ reason: 'TYPE', path: 'count' });
    expect(issue({ name: '书', ratio: Number.NaN })).toMatchObject({ reason: 'TYPE' });
    expect(issue({ name: '书', flag: 'yes' })).toMatchObject({ reason: 'TYPE', path: 'flag' });
    expect(issue({ name: '书', free: null })).toMatchObject({ reason: 'TYPE', path: 'free' });
    expect(issue({ name: '书', target: 3 })).toEqual({
      reason: 'TYPE',
      path: 'target',
      types: ['string', 'null'],
    });
  });

  it('枚举、数值范围与数组长度', () => {
    expect(issue({ name: '书', mode: 'slow' })).toEqual({ reason: 'ENUM', path: 'mode' });
    expect(issue({ name: '书', count: 0 })).toEqual({ reason: 'MINIMUM', path: 'count', limit: 1 });
    expect(issue({ name: '书', count: 6 })).toEqual({ reason: 'MAXIMUM', path: 'count', limit: 5 });
    expect(issue({ name: '书', ids: [] })).toEqual({ reason: 'MIN_ITEMS', path: 'ids', limit: 1 });
    expect(issue({ name: '书', ids: ['a', 'b', 'c'] })).toEqual({
      reason: 'MAX_ITEMS',
      path: 'ids',
      limit: 2,
    });
  });

  it('声明了字段的对象拒绝未知字段（含原型链上的键名），必填字段不能缺', () => {
    expect(issue({})).toEqual({ reason: 'MISSING', path: 'name' });
    expect(issue({ name: '书', extra: 1 })).toEqual({ reason: 'UNKNOWN', path: 'extra' });
    expect(issue({ name: '书', constructor: 'x' })).toEqual({
      reason: 'UNKNOWN',
      path: 'constructor',
    });
    expect(issue({ name: '书', toString: 'x' })).toEqual({ reason: 'UNKNOWN', path: 'toString' });
  });

  it('位置：嵌套字段用点号，数组元素用下标，接在给出的起始位置后面', () => {
    expect(issue({ name: '书', ids: ['a', 2] })).toMatchObject({ reason: 'TYPE', path: 'ids[1]' });
    expect(issue({ name: '书', scope: {} })).toEqual({ reason: 'MISSING', path: 'scope.chapters' });
    expect(issue({ name: '书', scope: { chapters: [{ id: 'c1' }, {}] } })).toEqual({
      reason: 'MISSING',
      path: 'scope.chapters[1].id',
    });
    expect(issue({}, 'input')).toEqual({ reason: 'MISSING', path: 'input.name' });
    expect(issue(3, 'input')).toMatchObject({ reason: 'TYPE', path: 'input' });
  });

  it('只报第一处：按参数里字段的先后，先查已有字段再查缺失的必填字段', () => {
    expect(issue({ mode: 'slow', count: 9 })).toEqual({ reason: 'ENUM', path: 'mode' });
    expect(issue({ extra: 1 })).toEqual({ reason: 'UNKNOWN', path: 'extra' });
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
