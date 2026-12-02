import './setup';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Chapter, Novel, Paragraph } from 'src/models/novel';
import { InvalidSearchPatternError } from 'src/services/agent-base/chapters/paragraph-scan';
import {
  findKeywordMatchRanges,
  resolveChapterScope,
  searchBookParagraphs,
  searchLoadedParagraphs,
  type ParagraphSearchRequest,
} from 'src/services/agent-base/chapters/paragraph-search';
import { FullTextIndexService } from 'src/services/full-text-index-service';
import { useBooksStore } from 'src/stores/books';
import { useSettingsStore } from 'src/stores/settings';

function paragraph(id: string, text: string, translation?: string): Paragraph {
  return translation === undefined
    ? { id, text, selectedTranslationId: '', translations: [] }
    : {
        id,
        text,
        selectedTranslationId: `tr-${id}`,
        translations: [{ id: `tr-${id}`, translation, aiModelId: 'm', language: 'zh-CN' }],
      };
}
function chapter(id: string, content: Paragraph[]): Chapter {
  const now = new Date(0);
  return {
    id,
    title: { original: id, translation: { id: `t-${id}`, translation: '', aiModelId: '' } },
    content,
    contentLoaded: true,
    createdAt: now,
    lastEdited: now,
  };
}

const ch1 = chapter('ch-1', [
  paragraph('p1', 'アリスは月光石を拾った。Moon', '爱丽丝捡起了月光石。'),
  paragraph('p2', '月光石は淡く光っている。月光石だ。', '月光石发着微光。是月光石。'),
  paragraph('p3', '風が吹いた。'),
  paragraph('p4', '……！'),
]);
const ch2 = chapter('ch-2', [
  paragraph('p5', '塔の上にも月光石があった。', '塔顶也有月光石。'),
  // 选用的译文是空白：不算已有译文
  paragraph('p6', '月光石は砕けた。', '   '),
]);
const ch3 = chapter('ch-3', [paragraph('p7', 'ボブは月光石を見た。', '鲍勃看见了月长石。')]);
const chapters = [ch1, ch2, ch3];
const book = {
  id: 'book-1',
  volumes: [
    { id: 'v1', title: 'v1', chapters: [ch1, ch2] },
    { id: 'v2', title: 'v2', chapters: [ch3] },
  ],
} as unknown as Novel;

type RequestOverrides = Partial<ParagraphSearchRequest>;
const keywords = (...words: string[]): ParagraphSearchRequest['match'] => ({
  kind: 'keywords',
  keywords: words,
});
async function search(overrides: RequestOverrides, scope: readonly Chapter[] = chapters) {
  return searchBookParagraphs(scope, 'zh-CN', {
    match: keywords('月光石'),
    searchIn: 'both',
    limit: 10,
    engine: { kind: 'scan' },
    ...overrides,
  });
}
const ids = async (overrides: RequestOverrides, scope?: readonly Chapter[]) =>
  (await search(overrides, scope)).hits.map((hit) => hit.paragraph.id);

describe('段落搜索（站内工具与外部工具共用的入口）', () => {
  beforeEach(async () => {
    await useSettingsStore().loadSettings();
    await useBooksStore().loadBooks();
  });
  afterEach(() => vi.restoreAllMocks());

  describe('线性扫描', () => {
    it('按阅读顺序返回命中的段落及所在章节，可限定原文或译文', async () => {
      const both = await search({});
      expect(both.hits.map((hit) => [hit.chapter.id, hit.index, hit.paragraph.id])).toEqual([
        ['ch-1', 0, 'p1'],
        ['ch-1', 1, 'p2'],
        ['ch-2', 0, 'p5'],
        ['ch-2', 1, 'p6'],
        ['ch-3', 0, 'p7'],
      ]);
      expect(both.hasMore).toBe(false);

      const translation = await search({ match: keywords('爱丽丝'), searchIn: 'translation' });
      expect(translation.hits.map((hit) => hit.paragraph.id)).toEqual(['p1']);
      expect(translation.hits[0]?.translation).toBe('爱丽丝捡起了月光石。');
      // 只搜原文时，只在译文里出现的词不算命中
      expect(await ids({ match: keywords('爱丽丝'), searchIn: 'original' })).toEqual([]);
    });

    it('超过上限时说明还有更多，offset 跳过已取的命中', async () => {
      const first = await search({ limit: 2 });
      expect(first.hits.map((hit) => hit.paragraph.id)).toEqual(['p1', 'p2']);
      expect(first.hasMore).toBe(true);
      const rest = await search({ limit: 3, engine: { kind: 'scan', offset: 2 } });
      expect(rest.hits.map((hit) => hit.paragraph.id)).toEqual(['p5', 'p6', 'p7']);
      expect(rest.hasMore).toBe(false);
    });

    it('order: desc 从最后一章的最后一段往前找', async () => {
      expect(await ids({ limit: 2, engine: { kind: 'scan', order: 'desc' } })).toEqual([
        'p7',
        'p6',
      ]);
      expect(await ids({ limit: 2, engine: { kind: 'scan', order: 'desc', offset: 2 } })).toEqual([
        'p5',
        'p2',
      ]);
    });

    it('多个关键词任一命中即可；没有有效关键词时没有命中', async () => {
      expect(await ids({ match: keywords('アリス', 'ボブ'), searchIn: 'original' })).toEqual([
        'p1',
        'p7',
      ]);
      expect(await ids({ match: keywords() })).toEqual([]);
      expect(await ids({ match: keywords('', '  ') })).toEqual([]);
    });

    it('大小写与模糊由选项决定', async () => {
      const original = (match: ParagraphSearchRequest['match']) =>
        ids({ match, searchIn: 'original' });
      expect(await original(keywords('moon'))).toEqual(['p1']);
      expect(await original({ kind: 'keywords', keywords: ['moon'], caseSensitive: true })).toEqual(
        [],
      );
      expect(await original(keywords('アリスは月光岩を'))).toEqual([]);
      expect(
        await original({ kind: 'keywords', keywords: ['アリスは月光岩を'], fuzzy: true }),
      ).toEqual(['p1']);
      // 模糊匹配同样支持多个关键词
      expect(
        await original({
          kind: 'keywords',
          keywords: ['アリスは月光岩を', 'ボブは月光岩を見た'],
          fuzzy: true,
        }),
      ).toEqual(['p1', 'p7']);
    });

    it('只有空白的词默认忽略；明确要找空白时照样匹配', async () => {
      const spaced = [
        chapter('ch-s', [paragraph('s1', '原文', 'a b'), paragraph('s2', '原文', 'ab')]),
      ];
      const blank = (matchWhitespace: boolean) =>
        ids(
          {
            match: { kind: 'keywords', keywords: [' ', ''], matchWhitespace },
            searchIn: 'translation',
          },
          spaced,
        );
      expect(await blank(false)).toEqual([]);
      expect(await blank(true)).toEqual(['s1']);
    });

    it('同一标点的不同写法：开启后半角与全角视为相同，默认严格按字面', async () => {
      const punctuated = [
        chapter('ch-p', [
          paragraph('q1', '原文', '你好,世界'),
          paragraph('q2', '原文', '你好，世界'),
          paragraph('q3', '原文', '你好世界'),
        ]),
      ];
      const find = (equivalentSymbols: boolean) =>
        ids(
          {
            match: { kind: 'keywords', keywords: ['好，世'], equivalentSymbols },
            searchIn: 'translation',
          },
          punctuated,
        );
      expect(await find(false)).toEqual(['q2']);
      expect(await find(true)).toEqual(['q1', 'q2']);
    });

    it('译文关键词：还要求当前选用的译文包含其中任一词（不区分大小写），先过滤再计数', async () => {
      // 原文都含「月光石」，译文写成「月长石」的只有 p7
      expect(await ids({ searchIn: 'original', translationKeywords: ['月长石'] })).toEqual(['p7']);
      expect(
        await ids({ searchIn: 'original', translationKeywords: ['不存在', '塔顶'], limit: 1 }),
      ).toEqual(['p5']);
      // 没有译文的段落不可能满足译文关键词
      expect(
        await ids({ match: keywords('風'), searchIn: 'original', translationKeywords: ['风'] }),
      ).toEqual([]);
    });

    it('只要已有译文：选用的译文为空白不算已有；先过滤再计数', async () => {
      expect(await ids({ match: keywords('月光石', '風'), searchIn: 'original' })).toEqual([
        'p1',
        'p2',
        'p3',
        'p5',
        'p6',
        'p7',
      ]);
      const translated = await search({
        match: keywords('月光石', '風'),
        searchIn: 'original',
        translatedOnly: true,
        limit: 4,
      });
      expect(translated.hits.map((hit) => hit.paragraph.id)).toEqual(['p1', 'p2', 'p5', 'p7']);
      expect(translated.hasMore).toBe(false);
    });

    it('跳过只有符号的段落：在计数之前过滤，不会占掉名额', async () => {
      const symbols = { kind: 'regex', pattern: '[…。]' } as const;
      expect(await ids({ match: symbols, searchIn: 'original', limit: 4 })).toEqual([
        'p1',
        'p2',
        'p3',
        'p4',
      ]);
      const skipped = await search({
        match: symbols,
        searchIn: 'original',
        skipSymbolOnly: true,
        limit: 4,
      });
      expect(skipped.hits.map((hit) => hit.paragraph.id)).toEqual(['p1', 'p2', 'p3', 'p5']);
      expect(skipped.hasMore).toBe(true);
    });
  });

  describe('正则', () => {
    it('支持正则与大小写选项；写错或可能卡死的正则抛出可识别的错误', async () => {
      const regex = (pattern: string, caseSensitive?: boolean) =>
        ids({
          match: { kind: 'regex', pattern, ...(caseSensitive ? { caseSensitive } : {}) },
          searchIn: 'original',
        });
      expect(await regex('^風')).toEqual(['p3']);
      expect(await regex('moon$')).toEqual(['p1']);
      expect(await regex('moon$', true)).toEqual([]);
      await expect(regex('(未闭合')).rejects.toBeInstanceOf(InvalidSearchPatternError);
      await expect(regex('(a+)+$')).rejects.toBeInstanceOf(InvalidSearchPatternError);
    });

    it('没有译文的段落不会被匹配空串的译文正则命中', async () => {
      expect(
        await ids({ match: { kind: 'regex', pattern: '^\\s*$' }, searchIn: 'translation' }),
      ).toEqual([]);
    });

    /** 换上假的 Worker 构造函数；jsdom 没有 URL.createObjectURL，一并补上 */
    async function withMockRegexWorker<T>(WorkerImpl: unknown, run: () => Promise<T>): Promise<T> {
      const targets: Array<[object, string, unknown]> = [
        [globalThis, 'Worker', WorkerImpl],
        [URL, 'createObjectURL', () => 'blob:mock-regex-worker'],
        [URL, 'revokeObjectURL', () => {}],
      ];
      const originals = targets.map(([owner, key]) => Object.getOwnPropertyDescriptor(owner, key));
      for (const [owner, key, value] of targets) {
        Object.defineProperty(owner, key, { configurable: true, writable: true, value });
      }
      try {
        return await run();
      } finally {
        targets.forEach(([owner, key], index) => {
          const original = originals[index];
          if (original) Object.defineProperty(owner, key, original);
          else delete (owner as Record<string, unknown>)[key];
        });
      }
    }

    it('一律在隔离的 Worker 里执行（带超时），不在主线程同步匹配', async () => {
      const payloads: Array<{ source: string; flags: string; texts: string[] }> = [];
      class MockRegexWorker {
        onmessage: ((ev: { data: unknown }) => void) | null = null;
        onerror: ((ev: { message?: string }) => void) | null = null;
        postMessage(payload: { source: string; flags: string; texts: string[] }) {
          payloads.push(payload);
          const pattern = new RegExp(payload.source, payload.flags);
          const matched = payload.texts.flatMap((text, index) =>
            pattern.test(text) ? [index] : [],
          );
          queueMicrotask(() => this.onmessage?.({ data: { matched } }));
        }
        terminate() {}
      }

      await withMockRegexWorker(MockRegexWorker, async () => {
        const insensitive = await search(
          { match: { kind: 'regex', pattern: '月光石' }, searchIn: 'original', limit: 1 },
          [ch1],
        );
        expect(insensitive.hits.map((hit) => hit.paragraph.id)).toEqual(['p1']);
        expect(insensitive.hasMore).toBe(true);
        expect(payloads).toHaveLength(1);
        expect(payloads[0]).toMatchObject({ source: '月光石', flags: 'i' });

        await search(
          { match: { kind: 'regex', pattern: '月光石', caseSensitive: true }, searchIn: 'both' },
          [ch1],
        );
        expect(payloads[1]?.flags).toBe('');
      });
    });

    it('Worker 无法启动时抛出错误，而不是回退到主线程或返回空结果', async () => {
      class BrokenWorker {
        constructor() {
          throw new Error('worker blocked by CSP');
        }
      }
      await withMockRegexWorker(BrokenWorker, async () => {
        const failed = search({ match: { kind: 'regex', pattern: '月光石' } }, [ch1]);
        await expect(failed).rejects.toBeInstanceOf(InvalidSearchPatternError);
        await expect(failed).rejects.toThrow(/worker unavailable/i);
      });
    });
  });

  describe('全文索引（不可用时退回线性扫描）', () => {
    const indexEngine = { kind: 'index', book } as const;
    const located = (target: Chapter, index: number) => ({
      paragraph: target.content![index]!,
      paragraphIndex: index,
      chapter: target,
      chapterIndex: 0,
      volume: book.volumes![0]!,
      volumeIndex: 0,
    });
    function mockIndex(results: ReturnType<typeof located>[] | Error) {
      vi.spyOn(FullTextIndexService, 'loadIndex').mockResolvedValue(
        {} as Awaited<ReturnType<typeof FullTextIndexService.loadIndex>>,
      );
      const spy = vi.spyOn(FullTextIndexService, 'search');
      if (results instanceof Error) return spy.mockRejectedValue(results);
      return spy.mockImplementation((_bookId, _keywords, options) =>
        Promise.resolve(results.slice(0, options?.maxResults ?? results.length)),
      );
    }

    it('候选取自索引并保持索引给出的顺序；多取一条用来判断还有没有更多', async () => {
      const indexSearch = mockIndex([located(ch3, 0), located(ch1, 1), located(ch1, 0)]);
      const result = await search({
        searchIn: 'original',
        translationKeywords: ['石'],
        translatedOnly: true,
        limit: 2,
        engine: indexEngine,
      });
      expect(result.hits.map((hit) => [hit.chapter.id, hit.index, hit.paragraph.id])).toEqual([
        ['ch-3', 0, 'p7'],
        ['ch-1', 1, 'p2'],
      ]);
      expect(result.hasMore).toBe(true);
      expect(indexSearch).toHaveBeenCalledWith('book-1', ['月光石'], {
        novel: book,
        language: 'zh-CN',
        searchInOriginal: true,
        searchInTranslations: false,
        translationKeywords: ['石'],
        onlyWithTranslation: true,
        maxResults: 3,
      });
    });

    it('索引给出的候选仍按同一套规则核对：不符合的、范围之外的、只有符号的都不算', async () => {
      const indexSearch = mockIndex([
        located(ch1, 2), // 原文不含关键词
        located(ch3, 0), // 不在搜索范围内
        located(ch1, 3), // 只有符号
        located(ch1, 0),
        located(ch1, 1),
      ]);
      const result = await search(
        {
          match: keywords('月光石', '…'),
          searchIn: 'original',
          skipSymbolOnly: true,
          limit: 1,
          engine: indexEngine,
        },
        [ch1, ch2],
      );
      // 第一批候选被过滤后不够数时，再向索引多要一些
      expect(result.hits.map((hit) => hit.paragraph.id)).toEqual(['p1']);
      expect(result.hasMore).toBe(true);
      expect(indexSearch.mock.calls.length).toBeGreaterThan(1);
    });

    it('只搜一章时把章节交给索引过滤', async () => {
      const indexSearch = mockIndex([located(ch2, 0)]);
      expect(await ids({ searchIn: 'translation', engine: indexEngine }, [ch2])).toEqual(['p5']);
      expect(indexSearch.mock.calls[0]?.[2]).toMatchObject({
        chapterId: 'ch-2',
        searchInOriginal: false,
        searchInTranslations: true,
      });
    });

    it('索引不可用或出错时退回线性扫描，结果按阅读顺序', async () => {
      vi.spyOn(FullTextIndexService, 'loadIndex').mockResolvedValue(null);
      const unavailable = vi.spyOn(FullTextIndexService, 'search');
      expect(await ids({ searchIn: 'original', limit: 2, engine: indexEngine })).toEqual([
        'p1',
        'p2',
      ]);
      expect(unavailable).not.toHaveBeenCalled();

      vi.restoreAllMocks();
      mockIndex(new Error('index broken'));
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      expect(await ids({ searchIn: 'original', limit: 2, engine: indexEngine })).toEqual([
        'p1',
        'p2',
      ]);
    });

    it('索引只会做不区分大小写的子串匹配：正则、模糊、区分大小写一律线性扫描', async () => {
      const indexSearch = mockIndex([]);
      expect(
        await ids({
          match: { kind: 'regex', pattern: '^風' },
          searchIn: 'original',
          engine: indexEngine,
        }),
      ).toEqual(['p3']);
      expect(
        await ids({
          match: { kind: 'keywords', keywords: ['アリスは月光岩を'], fuzzy: true },
          searchIn: 'original',
          engine: indexEngine,
        }),
      ).toEqual(['p1']);
      expect(
        await ids({
          match: { kind: 'keywords', keywords: ['Moon'], caseSensitive: true },
          searchIn: 'original',
          engine: indexEngine,
        }),
      ).toEqual(['p1']);
      expect(indexSearch).not.toHaveBeenCalled();
    });

    it('索引不认识的匹配选项（标点的不同写法、查找空白）一律线性扫描', async () => {
      const indexSearch = mockIndex([]);
      expect(
        await ids({
          match: { kind: 'keywords', keywords: ['月光石.'], equivalentSymbols: true },
          searchIn: 'translation',
          engine: indexEngine,
        }),
      ).toEqual(['p1', 'p2', 'p5']);
      expect(
        await ids(
          {
            match: { kind: 'keywords', keywords: [' '], matchWhitespace: true },
            searchIn: 'original',
            engine: indexEngine,
          },
          [chapter('ch-s', [paragraph('s1', 'a b'), paragraph('s2', 'ab')])],
        ),
      ).toEqual(['s1']);
      expect(indexSearch).not.toHaveBeenCalled();
    });
  });

  describe('已在内存里的一组段落（界面在打开着的那一章里搜索）', () => {
    const words = (...list: string[]) => ({ kind: 'keywords', keywords: list }) as const;
    const found = (
      request: Partial<Parameters<typeof searchLoadedParagraphs>[2]>,
      paragraphs: readonly Paragraph[] = ch1.content!,
    ) =>
      searchLoadedParagraphs(paragraphs, 'zh-CN', {
        match: words('月光石'),
        searchIn: 'translation',
        ...request,
      }).map((hit) => [hit.index, hit.paragraph.id]);

    it('同步给出命中的段落及其序号，命中规则与全书搜索相同', () => {
      expect(found({})).toEqual([
        [0, 'p1'],
        [1, 'p2'],
      ]);
      expect(found({ match: words('moon'), searchIn: 'original' })).toEqual([[0, 'p1']]);
      expect(
        found({
          match: { kind: 'keywords', keywords: ['moon'], caseSensitive: true },
          searchIn: 'original',
        }),
      ).toEqual([]);
      expect(found({ match: words('風'), searchIn: 'both' })).toEqual([[2, 'p3']]);
      expect(found({ match: words('', ' ') })).toEqual([]);
      expect(found({ searchIn: 'both', skipSymbolOnly: true, match: words('！') })).toEqual([]);
      expect(found({ searchIn: 'original', translatedOnly: true })).toEqual([
        [0, 'p1'],
        [1, 'p2'],
      ]);
    });

    it('只要已有译文：选用的译文只有空白时不算已翻译（与进度统计的定义一致）', () => {
      const blank = [paragraph('b1', '月光石', '   '), paragraph('b2', '月光石', '月长石')];
      const request = {
        match: words('月光石'),
        searchIn: 'original',
        translatedOnly: true,
      } as const;
      expect(found(request, blank)).toEqual([[1, 'b2']]);
      // 界面上正在编辑、还没保存的译文被清成空白时同样不算
      expect(found({ ...request, translationOverrides: new Map([['b2', '  ']]) }, blank)).toEqual(
        [],
      );
    });

    it('还没保存的译文：给出时以它为准（界面上正在编辑的段落），原文不受影响', () => {
      const translationOverrides = new Map([
        ['p1', '编辑中，已经删掉了那个词'],
        ['p3', '编辑中：月光石'],
      ]);
      expect(found({ translationOverrides })).toEqual([
        [1, 'p2'],
        [2, 'p3'],
      ]);
      expect(found({ translationOverrides, searchIn: 'original' })).toEqual([
        [0, 'p1'],
        [1, 'p2'],
      ]);
    });
  });

  describe('一段文字里命中的位置（界面标出查找结果）', () => {
    type Keywords = Parameters<typeof findKeywordMatchRanges>[1];
    const ranges = (text: string, match: Omit<Keywords, 'kind'>) =>
      findKeywordMatchRanges(text, { kind: 'keywords', ...match }).map(({ start, end }) => [
        start,
        end,
      ]);
    const pieces = (text: string, match: Omit<Keywords, 'kind'>) =>
      ranges(text, match).map(([start, end]) => text.slice(start, end));

    it('按字面子串、默认不区分大小写，从前到后给出不重叠的起止位置', () => {
      expect(ranges('Moon and moon', { keywords: ['moon'] })).toEqual([
        [0, 4],
        [9, 13],
      ]);
      expect(ranges('Moon and moon', { keywords: ['moon'], caseSensitive: true })).toEqual([
        [9, 13],
      ]);
      expect(ranges('aaaaa', { keywords: ['aa'] })).toEqual([
        [0, 2],
        [2, 4],
      ]);
      expect(ranges('a.b', { keywords: ['.'] })).toEqual([[1, 2]]);
      expect(ranges('没有', { keywords: ['月'] })).toEqual([]);
      expect(ranges('', { keywords: ['月'] })).toEqual([]);
    });

    it('空白的词默认忽略，要求查找空白时照样标出；空字符串始终忽略', () => {
      expect(ranges('a b', { keywords: [' ', ''] })).toEqual([]);
      expect(ranges('a b  c', { keywords: [' ', ''], matchWhitespace: true })).toEqual([
        [1, 2],
        [3, 4],
        [4, 5],
      ]);
    });

    it('放宽标点时同一标点的各种写法都标出，长短不一的写法（省略号与连着的句点）也对得上', () => {
      const loose = { equivalentSymbols: true };
      expect(pieces('他说，好,吧', { keywords: [','], ...loose })).toEqual(['，', ',']);
      expect(pieces('他说，好,吧', { keywords: [','] })).toEqual([',']);
      expect(pieces('等等……好吧.....然后…完。。。', { keywords: ['…'], ...loose })).toEqual([
        '…',
        '…',
        '.....',
        '…',
        '。。。',
      ]);
      // 两处命中紧挨着、长短又不一样时，各自的边界仍然分得清
      expect(ranges('…....', { keywords: ['…'], ...loose })).toEqual([
        [0, 1],
        [1, 5],
      ]);
      expect(ranges('....…x', { keywords: ['…'], ...loose })).toEqual([
        [0, 4],
        [4, 5],
      ]);
      expect(pieces('啊......嗯……', { keywords: ['……'], ...loose })).toEqual(['......', '……']);
      expect(pieces('A….a...b', { keywords: ['a…'], ...loose })).toEqual(['A…', 'a...']);
    });

    it('多个关键词的命中合在一起，重叠的并成一段', () => {
      expect(ranges('月光石与月光', { keywords: ['月光', '光石'] })).toEqual([
        [0, 3],
        [4, 6],
      ]);
      expect(ranges('甲乙丙', { keywords: ['丙', '甲'] })).toEqual([
        [0, 1],
        [2, 3],
      ]);
    });

    it('模糊匹配没有确切的命中片段，不标', () => {
      expect(ranges('月光石', { keywords: ['月光石'], fuzzy: true })).toEqual([]);
    });

    it('与列出命中段落的是同一套规则：列出的段落一定标得出，没列出的一定标不出', () => {
      const texts = ['Moon， moon...', 'ＭＯＯＮ', '月 光', '……', 'none', '。。。'];
      const matchers: Array<Omit<Keywords, 'kind'>> = [
        { keywords: ['moon'] },
        { keywords: ['moon'], caseSensitive: true },
        { keywords: [','], equivalentSymbols: true },
        { keywords: ['…'], equivalentSymbols: true },
        { keywords: ['...'], equivalentSymbols: true },
        { keywords: [' '], matchWhitespace: true },
        { keywords: [' '] },
        { keywords: ['月', 'n'] },
      ];
      for (const match of matchers) {
        const listed = new Set(
          searchLoadedParagraphs(
            texts.map((text, index) => paragraph(`t${index}`, '原文', text)),
            'zh-CN',
            { match: { kind: 'keywords', ...match }, searchIn: 'translation' },
          ).map((hit) => hit.index),
        );
        texts.forEach((text, index) => {
          expect([JSON.stringify(match), text, ranges(text, match).length > 0]).toEqual([
            JSON.stringify(match),
            text,
            listed.has(index),
          ]);
        });
      }
    });
  });

  describe('搜索范围', () => {
    const scopeIds = (scope: Parameters<typeof resolveChapterScope>[1]) => {
      const resolved = resolveChapterScope(book, scope);
      return resolved.ok ? resolved.chapters.map((entry) => entry.id) : resolved;
    };

    it('不限定时是全书，按卷章顺序', () => {
      expect(scopeIds({})).toEqual(['ch-1', 'ch-2', 'ch-3']);
    });

    it('可以限定一章、一卷、某一章之前；卷与「之前」可以同时用', () => {
      expect(scopeIds({ chapterId: 'ch-2' })).toEqual(['ch-2']);
      expect(scopeIds({ volumeId: 'v1' })).toEqual(['ch-1', 'ch-2']);
      expect(scopeIds({ beforeChapterId: 'ch-3' })).toEqual(['ch-1', 'ch-2']);
      expect(scopeIds({ beforeChapterId: 'ch-1' })).toEqual([]);
      expect(scopeIds({ volumeId: 'v1', beforeChapterId: 'ch-2' })).toEqual(['ch-1']);
      expect(scopeIds({ volumeId: 'v2', beforeChapterId: 'ch-2' })).toEqual([]);
    });

    it('章节或卷不存在、限定一章又限定卷或「之前」时说明原因', () => {
      expect(scopeIds({ chapterId: 'missing' })).toEqual({
        ok: false,
        reason: 'CHAPTER_NOT_FOUND',
        id: 'missing',
      });
      expect(scopeIds({ beforeChapterId: 'missing' })).toEqual({
        ok: false,
        reason: 'CHAPTER_NOT_FOUND',
        id: 'missing',
      });
      expect(scopeIds({ volumeId: 'missing' })).toEqual({
        ok: false,
        reason: 'VOLUME_NOT_FOUND',
        id: 'missing',
      });
      expect(scopeIds({ chapterId: 'ch-1', volumeId: 'v1' })).toEqual({
        ok: false,
        reason: 'CONFLICTING_SCOPE',
      });
      expect(scopeIds({ chapterId: 'ch-1', beforeChapterId: 'ch-2' })).toEqual({
        ok: false,
        reason: 'CONFLICTING_SCOPE',
      });
      // 章节不存在优先于参数冲突
      expect(scopeIds({ chapterId: 'missing', volumeId: 'v1' })).toMatchObject({
        reason: 'CHAPTER_NOT_FOUND',
      });
    });
  });
});
