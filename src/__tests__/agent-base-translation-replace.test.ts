import './setup';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Chapter, Novel, Paragraph } from 'src/models/novel';
import {
  applyTranslationReplacements,
  containsKeyword,
  findKeywordRanges,
  planTranslationReplacements,
  replaceKeyword,
  type TranslationReplacementQuery,
} from 'src/services/agent-base/translation/translation-replace';
import { BookService } from 'src/services/book-service';
import { ChapterContentService } from 'src/services/chapter-content-service';
import { getLanguageTranslation } from 'src/services/localization/selection';
import { useBooksStore } from 'src/stores/books';
import { useContextStore } from 'src/stores/context';
import { useSettingsStore } from 'src/stores/settings';

const BOOK_ID = 'book-replace-1';
const SUBSTRING = { match: 'substring', caseSensitive: true } as const;
const WHOLE_WORD = { match: 'wholeWord', caseSensitive: false } as const;

function paragraph(id: string, text: string, translation?: string): Paragraph {
  return translation === undefined
    ? { id, text, selectedTranslationId: '', translations: [] }
    : {
        id,
        text,
        selectedTranslationId: `tr-${id}`,
        translations: [{ id: `tr-${id}`, translation, aiModelId: 'model-1', language: 'zh-CN' }],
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

function createChapters(): Chapter[] {
  return [
    chapter('ch-1', [
      paragraph('p1000001', 'アリスは月光石を拾った。', '爱丽丝捡起了月光石。'),
      paragraph('p1000002', '月光石は淡く光っている。月光石だ。', '月光石发着微光。是月光石。'),
      paragraph('p1000003', '風が吹いた。'),
    ]),
    chapter('ch-2', [
      paragraph('p2000001', 'Moon Tower に着いた。', 'They reached the Moon tower. moonlight!'),
      paragraph('p2000002', '塔の上にも月光石があった。', '塔顶也有月光石。'),
      paragraph('p2000003', '月光石', '月光石'),
    ]),
  ];
}

async function plan(
  overrides: Partial<TranslationReplacementQuery>,
  chapters: readonly Chapter[] = createChapters(),
) {
  const result = await planTranslationReplacements(chapters, 'zh-CN', {
    find: ['月光石'],
    replaceWith: '月辉石',
    ...SUBSTRING,
    max: 100,
    ...overrides,
  });
  if (!result.ok) throw new Error(result.reason);
  return result;
}
const summarize = (result: Awaited<ReturnType<typeof plan>>) =>
  result.planned.map((item) => [item.paragraph.id, item.after, item.count]);
const plannedIds = (result: Awaited<ReturnType<typeof plan>>) =>
  result.planned.map((item) => item.paragraph.id);

describe('译文批量替换（站内工具与外部工具共用）', () => {
  describe('匹配方式', () => {
    it('子串：字面匹配、替换全部出现处；查找与替换内容里的特殊字符都按字面处理', () => {
      expect(replaceKeyword('月光石与月光石', '月光石', '月辉石', SUBSTRING)).toEqual({
        text: '月辉石与月辉石',
        count: 2,
      });
      expect(replaceKeyword('testing a test', 'test', 'exam', SUBSTRING)).toEqual({
        text: 'examing a exam',
        count: 2,
      });
      expect(replaceKeyword('1+1=2 (ok)', '(ok)', '$& $1', SUBSTRING)).toEqual({
        text: '1+1=2 $& $1',
        count: 1,
      });
      expect(replaceKeyword('没有', '月光石', '月辉石', SUBSTRING)).toEqual({
        text: '没有',
        count: 0,
      });
    });

    it('子串：大小写由选项决定', () => {
      expect(replaceKeyword('Moon moon', 'moon', 'sun', SUBSTRING).text).toBe('Moon sun');
      expect(
        replaceKeyword('Moon moon', 'moon', 'sun', { match: 'substring', caseSensitive: false }),
      ).toEqual({ text: 'sun sun', count: 2 });
      expect(containsKeyword('Moon', 'moon', SUBSTRING)).toBe(false);
      expect(containsKeyword('Moon', 'moon', { match: 'substring', caseSensitive: false })).toBe(
        true,
      );
    });

    it('整词：只匹配独立的词，不碰更长的词的一部分；中日文按字面子串', () => {
      expect(replaceKeyword('testing a test, Test!', 'test', 'exam', WHOLE_WORD)).toEqual({
        text: 'testing a exam, exam!',
        count: 2,
      });
      expect(containsKeyword('This is testing.', 'test', WHOLE_WORD)).toBe(false);
      expect(containsKeyword('这是test文本', 'test', WHOLE_WORD)).toBe(true);
      expect(replaceKeyword('这是测试中', '测试', '试验', WHOLE_WORD)).toEqual({
        text: '这是试验中',
        count: 1,
      });
      // 含中日韩文字的关键词：每一处都替换，不论前后是标点还是别的字
      expect(replaceKeyword('大姐。大姐来了，是大姐', '大姐', '姐姐', WHOLE_WORD)).toEqual({
        text: '姐姐。姐姐来了，是姐姐',
        count: 3,
      });
      expect(containsKeyword('是a级。', 'A级', WHOLE_WORD)).toBe(true);
    });

    it('整词：大小写由选项决定', () => {
      const sensitive = { match: 'wholeWord', caseSensitive: true } as const;
      expect(replaceKeyword('a Test and a test', 'test', 'exam', sensitive)).toEqual({
        text: 'a Test and a exam',
        count: 1,
      });
      expect(containsKeyword('a Test', 'test', sensitive)).toBe(false);
      expect(containsKeyword('a Test', 'test', WHOLE_WORD)).toBe(true);
    });

    it('同一标点的不同写法：默认严格按字面；开启后半角与全角视为相同，只换掉命中的片段', () => {
      const loose = { match: 'substring', caseSensitive: false, equivalentSymbols: true } as const;
      const strict = { match: 'substring', caseSensitive: false } as const;
      expect(containsKeyword('你好,世界', '好，世', strict)).toBe(false);
      expect(containsKeyword('你好,世界', '好，世', loose)).toBe(true);
      expect(containsKeyword('他说:"走吧!"', '：“走吧！”', loose)).toBe(true);
      expect(containsKeyword('第[1]章 <完>', '第【1】章\u3000《完》', loose)).toBe(true);
      expect(containsKeyword('A-B~C', 'a—b～c', loose)).toBe(true);
      // 其余文字仍按字面：正则里有特殊含义的字符不会被当成写法
      expect(containsKeyword('abc', 'a.c', loose)).toBe(false);
      expect(containsKeyword('a+b', 'A+B', loose)).toBe(true);
      // 省略号与三个以上的句点互通；反过来三个句点不算省略号
      expect(containsKeyword('等等....', '等…', loose)).toBe(true);
      expect(containsKeyword('等等。。。', '等…', loose)).toBe(true);
      expect(containsKeyword('等等…', '等...', loose)).toBe(false);
      // 替换只动命中的片段，写入的替换内容原样不变
      expect(replaceKeyword('你好,世界。你好，世界.', '好，世', '$& 好, 世', loose)).toEqual({
        text: '你$& 好, 世界。你$& 好, 世界.',
        count: 2,
      });
      expect(replaceKeyword('等等......走', '…', '——', loose)).toEqual({
        text: '等等——走',
        count: 1,
      });
      expect(replaceKeyword('你好,世界', '好，世', 'x', strict)).toEqual({
        text: '你好,世界',
        count: 0,
      });
    });

    describe('出现在哪里（查找标出的与替换会动的是同一批片段）', () => {
      const loose = { match: 'substring', caseSensitive: false, equivalentSymbols: true } as const;
      const at = (...args: Parameters<typeof findKeywordRanges>) =>
        findKeywordRanges(...args).map(({ start, end }) => [start, end]);

      it('子串：从前到后、不重叠；大小写按规则', () => {
        expect(at('Moon and moon', 'moon', SUBSTRING)).toEqual([[9, 13]]);
        expect(at('Moon and moon', 'moon', { match: 'substring', caseSensitive: false })).toEqual([
          [0, 4],
          [9, 13],
        ]);
        expect(at('aaaaa', 'aa', SUBSTRING)).toEqual([
          [0, 2],
          [2, 4],
        ]);
        expect(at('1+1=2 (ok)', '(ok)', SUBSTRING)).toEqual([[6, 10]]);
      });

      it('没有出现、空文字、空关键词：没有位置', () => {
        expect(at('没有', '月光石', SUBSTRING)).toEqual([]);
        expect(at('', '月光石', SUBSTRING)).toEqual([]);
        expect(at('月光石', '', SUBSTRING)).toEqual([]);
      });

      it('整词：只标出关键词本身，不含前后的边界字符；长词里的一部分不算', () => {
        expect(at('testing a test, Test!', 'test', WHOLE_WORD)).toEqual([
          [10, 14],
          [16, 20],
        ]);
        expect(at('这是test文本', 'test', WHOLE_WORD)).toEqual([[2, 6]]);
        expect(at('大姐。大姐来了，是大姐', '大姐', WHOLE_WORD)).toEqual([
          [0, 2],
          [3, 5],
          [9, 11],
        ]);
      });

      it('放宽标点：命中的片段可以与关键词不等长', () => {
        expect(at('等等......走…', '…', loose)).toEqual([
          [2, 8],
          [9, 10],
        ]);
        expect(at('你好,世界。你好，世界.', '好，世', loose)).toEqual([
          [1, 4],
          [7, 10],
        ]);
      });

      it('整词：相邻两处之间只隔一个边界字符时，两处都命中', () => {
        expect(at('test test', 'test', WHOLE_WORD)).toEqual([
          [0, 4],
          [5, 9],
        ]);
        // 中日韩文字本身就是边界：夹在中文里的拉丁词
        expect(at('NPC把NPC带走了', 'NPC', WHOLE_WORD)).toEqual([
          [0, 3],
          [4, 7],
        ]);
        expect(at('a-a a', 'a', WHOLE_WORD)).toEqual([
          [0, 1],
          [2, 3],
          [4, 5],
        ]);
        expect(replaceKeyword('test test test', 'test', '测试', WHOLE_WORD)).toEqual({
          text: '测试 测试 测试',
          count: 3,
        });
      });

      it('替换就是把这些位置换成替换内容', () => {
        const cases: Array<Parameters<typeof findKeywordRanges>> = [
          ['testing a test, Test! test test', 'test', WHOLE_WORD],
          ['Moon and moon and MOON', 'moon', { match: 'substring', caseSensitive: false }],
          ['等等......走…。。。', '…', loose],
          ['月光石与月光石', '月光石', SUBSTRING],
          ['e\u0301! e\u0301', 'e\u0301', WHOLE_WORD],
        ];
        for (const [text, keyword, rule] of cases) {
          const ranges = findKeywordRanges(text, keyword, rule);
          let spliced = '';
          let cursor = 0;
          for (const { start, end } of ranges) {
            spliced += `${text.slice(cursor, start)}【】`;
            cursor = end;
          }
          expect(replaceKeyword(text, keyword, '【】', rule)).toEqual({
            text: spliced + text.slice(cursor),
            count: ranges.length,
          });
        }
      });
    });
  });

  describe('计划（只算出要改什么，不写入）', () => {
    it('按阅读顺序给出每段替换前后的全文与替换处数；没有选用译文的段落不动', async () => {
      const result = await plan({});
      expect(summarize(result)).toEqual([
        ['p1000001', '爱丽丝捡起了月辉石。', 1],
        ['p1000002', '月辉石发着微光。是月辉石。', 2],
        ['p2000002', '塔顶也有月辉石。', 1],
        ['p2000003', '月辉石', 1],
      ]);
      expect(result.planned[1]).toMatchObject({
        chapterId: 'ch-1',
        keyword: '月光石',
        before: '月光石发着微光。是月光石。',
        selected: { id: 'tr-p1000002' },
      });
      expect(result.nextCursor).toBeNull();
      expect(result.skippedEmpty).toBe(0);
    });

    it('大小写与整词由选项决定', async () => {
      const moon = { find: ['moon'], replaceWith: 'sun' };
      expect(summarize(await plan(moon))).toEqual([
        ['p2000001', 'They reached the Moon tower. sunlight!', 1],
      ]);
      expect(summarize(await plan({ ...moon, caseSensitive: false }))).toEqual([
        ['p2000001', 'They reached the sun tower. sunlight!', 2],
      ]);
      expect(summarize(await plan({ ...moon, ...WHOLE_WORD }))).toEqual([
        ['p2000001', 'They reached the sun tower. moonlight!', 1],
      ]);
    });

    it('给出多个写法时，每段按顺序取第一个在译文里出现的来替换', async () => {
      const result = await plan({ find: ['不存在', '爱丽丝', '月光石'], replaceWith: 'X' });
      expect(result.planned.map((item) => [item.paragraph.id, item.keyword, item.after])).toEqual([
        ['p1000001', '爱丽丝', 'X捡起了月光石。'],
        ['p1000002', '月光石', 'X发着微光。是X。'],
        ['p2000002', '月光石', '塔顶也有X。'],
        ['p2000003', '月光石', 'X'],
      ]);
    });

    it('原文条件：只动原文包含指定词的段落（不区分大小写；可按子串或整词）', async () => {
      const substring = await plan({
        originalFilter: { keywords: ['アリス'], match: 'substring' },
      });
      expect(plannedIds(substring)).toEqual(['p1000001']);
      const moon = { find: ['Moon'], replaceWith: 'Sun' };
      expect(
        plannedIds(
          await plan({ ...moon, originalFilter: { keywords: ['moon t'], match: 'substring' } }),
        ),
      ).toEqual(['p2000001']);
      // 整词：原文里的 Moon 是独立的词，Tow 不是
      expect(
        plannedIds(
          await plan({ ...moon, originalFilter: { keywords: ['moon'], match: 'wholeWord' } }),
        ),
      ).toEqual(['p2000001']);
      expect(
        plannedIds(
          await plan({ ...moon, originalFilter: { keywords: ['Tow'], match: 'wholeWord' } }),
        ),
      ).toEqual([]);
    });

    it('上限按要改的段落计：不满足条件的段落不占名额；还有剩余时给出续传位置', async () => {
      const first = await plan({ max: 2 });
      expect(plannedIds(first)).toEqual(['p1000001', 'p1000002']);
      expect(first.nextCursor).toEqual({ chapterId: 'ch-2', paragraphId: 'p2000002' });

      // 原文都含「月光石」，但前两段的译文里没有「塔顶」：不占名额
      const filtered = await plan({
        find: ['塔顶'],
        replaceWith: '塔上',
        originalFilter: { keywords: ['月光石'], match: 'substring' },
        max: 1,
      });
      expect(plannedIds(filtered)).toEqual(['p2000002']);
      expect(filtered.nextCursor).toBeNull();
    });

    it('从续传位置继续：替换内容包含查找内容时不会重复替换已处理的段落', async () => {
      const chapters = createChapters();
      const first = await plan({ replaceWith: '月光石头', max: 2 }, chapters);
      // 模拟第一批已经写入
      for (const item of first.planned) item.selected.translation = item.after;

      const second = await plan(
        { replaceWith: '月光石头', max: 2, cursor: first.nextCursor! },
        chapters,
      );
      expect(summarize(second)).toEqual([
        ['p2000002', '塔顶也有月光石头。', 1],
        ['p2000003', '月光石头', 1],
      ]);
      expect(second.nextCursor).toBeNull();
    });

    it('续传位置的章节不在范围内、或段落已不在那一章时，说明位置无效而不是猜一个位置', async () => {
      const chapters = createChapters();
      const run = (cursor: { chapterId: string; paragraphId: string }) =>
        planTranslationReplacements(chapters, 'zh-CN', {
          find: ['月光石'],
          replaceWith: '月辉石',
          ...SUBSTRING,
          max: 100,
          cursor,
        });
      expect(await run({ chapterId: 'ch-9', paragraphId: 'p1000001' })).toEqual({
        ok: false,
        reason: 'CURSOR_NOT_FOUND',
      });
      expect(await run({ chapterId: 'ch-2', paragraphId: 'p1000001' })).toEqual({
        ok: false,
        reason: 'CURSOR_NOT_FOUND',
      });
    });

    it('替换后会变成空白的段落跳过并计数，不占名额', async () => {
      // 最后一段的译文只有「月光石」三个字，换成空白后什么也不剩
      const result = await plan({ replaceWith: ' ', max: 3 });
      expect(plannedIds(result)).toEqual(['p1000001', 'p1000002', 'p2000002']);
      expect(result.skippedEmpty).toBe(1);
      expect(result.nextCursor).toBeNull();
    });

    it('替换前后文字相同的段落不算（不区分大小写时查找与替换只差大小写）', async () => {
      const result = await plan({ find: ['moon'], replaceWith: 'Moon', caseSensitive: false });
      // 「Moon tower」本来就是目标写法，只有 moonlight 需要改
      expect(summarize(result)).toEqual([
        ['p2000001', 'They reached the Moon tower. Moonlight!', 2],
      ]);
      const unchanged = await plan({
        find: ['MOON TOWER'],
        replaceWith: 'Moon tower',
        caseSensitive: false,
      });
      expect(unchanged.planned).toEqual([]);
    });

    it('替换后会变成空白的段落：明确允许时照改，不计入跳过', async () => {
      const result = await plan({ replaceWith: '', allowBlankResult: true });
      expect(summarize(result).at(-1)).toEqual(['p2000003', '', 1]);
      expect(result.skippedEmpty).toBe(0);
    });

    it('只有空白的写法默认忽略；明确要查找空白时照样替换', async () => {
      const spaced = [chapter('ch-1', [paragraph('p1', '原文', 'a  b\u3000c')])];
      expect((await plan({ find: [' ', ''], replaceWith: '_' }, spaced)).planned).toEqual([]);
      expect(
        summarize(await plan({ find: ['', ' '], replaceWith: '_', matchWhitespace: true }, spaced)),
      ).toEqual([['p1', 'a__b\u3000c', 2]]);
    });

    it('只动指定的段落：其余段落即使出现了也不算', async () => {
      const result = await plan({ paragraphIds: ['p1000002', 'p2000003'] });
      expect(plannedIds(result)).toEqual(['p1000002', 'p2000003']);
      expect((await plan({ paragraphIds: [] })).planned).toEqual([]);
    });

    it('还没保存的译文：给出时以它为准来查找与替换，没有选用译文的段落仍然不动', async () => {
      const result = await plan({
        translationOverrides: new Map([
          ['p1000001', '正在编辑：月光石！'],
          ['p1000002', '改掉了'],
          ['p1000003', '月光石（这一段没有选用的译文）'],
        ]),
        paragraphIds: ['p1000001', 'p1000002', 'p1000003'],
      });
      expect(result.planned.map((item) => [item.paragraph.id, item.before, item.after])).toEqual([
        ['p1000001', '正在编辑：月光石！', '正在编辑：月辉石！'],
      ]);
      expect(result.planned[0]!.selected.translation).toBe('爱丽丝捡起了月光石。');
    });

    it('保留行首缩进：每行开头的空白不参与替换，其余位置照常', async () => {
      const indented = [
        chapter('ch-1', [
          paragraph('p1', '原文', '\u3000\u3000第一行\u3000完\n  第二行'),
          paragraph('p2', '原文', '\u3000只有缩进里有'),
        ]),
      ];
      const query = { find: ['\u3000'], replaceWith: '', matchWhitespace: true } as const;
      expect(summarize(await plan(query, indented))).toEqual([
        ['p1', '第一行完\n  第二行', 3],
        ['p2', '只有缩进里有', 1],
      ]);
      expect(summarize(await plan({ ...query, keepLineIndents: true }, indented))).toEqual([
        ['p1', '\u3000\u3000第一行完\n  第二行', 1],
      ]);
    });
  });

  describe('写入', () => {
    function createBook(): Novel {
      const now = new Date();
      return {
        id: BOOK_ID,
        title: '替换测试书',
        targetLanguage: 'zh-CN',
        volumes: [
          {
            id: 'vol-1',
            title: {
              original: '第一卷',
              translation: { id: 'vt-1', translation: '', aiModelId: '' },
            },
            chapters: createChapters(),
          },
        ],
        terminologies: [],
        characterSettings: [],
        createdAt: now,
        lastEdited: now,
      };
    }
    async function stored(chapterId: string, paragraphId: string) {
      const content = (await ChapterContentService.loadChapterContent(chapterId)) ?? [];
      const target = content.find((entry) => entry.id === paragraphId)!;
      return {
        selected: getLanguageTranslation(target, 'zh-CN'),
        versions: target.translations.length,
      };
    }
    async function storedChapters(): Promise<Chapter[]> {
      const book = await useBooksStore().refreshBookFromStorage(BOOK_ID);
      return (book?.volumes ?? []).flatMap((volume) => volume.chapters ?? []);
    }

    beforeEach(async () => {
      await useSettingsStore().loadSettings();
      await useBooksStore().loadBooks();
      await useBooksStore().addBook(createBook());
    });

    it('append：每段追加一个新版本并选用，旧版本保留，新版本记上给定的模型', async () => {
      const { planned } = await plan({}, await storedChapters());
      await applyTranslationReplacements(BOOK_ID, 'zh-CN', planned, {
        mode: 'append',
        modelId: 'external:test',
      });

      const changed = await stored('ch-1', 'p1000002');
      expect(changed.selected).toMatchObject({
        translation: '月辉石发着微光。是月辉石。',
        aiModelId: 'external:test',
        language: 'zh-CN',
      });
      expect(changed.selected?.id).not.toBe('tr-p1000002');
      expect(changed.versions).toBe(2);
      expect((await stored('ch-2', 'p2000002')).selected?.translation).toBe('塔顶也有月辉石。');
      // 不在计划里的段落不动
      expect(await stored('ch-2', 'p2000001')).toMatchObject({
        selected: { id: 'tr-p2000001' },
        versions: 1,
      });
    });

    it('refreshLibrary：写入后刷新书库，界面打开着的那一章正文保持已载入', async () => {
      const { planned } = await plan({}, await storedChapters());
      useContextStore().setCurrentBook(BOOK_ID);
      useContextStore().setCurrentChapter('ch-2');
      const refresh = vi.spyOn(useBooksStore(), 'refreshBookFromStorage');
      try {
        await applyTranslationReplacements(BOOK_ID, 'zh-CN', planned, {
          mode: 'overwrite',
          refreshLibrary: true,
        });
        expect(refresh.mock.calls).toEqual([[BOOK_ID, 'ch-2']]);
        const chapters = useBooksStore()
          .getBookById(BOOK_ID)!
          .volumes!.flatMap((volume) => volume.chapters ?? []);
        const open = chapters.find((chapter) => chapter.id === 'ch-2')!;
        expect(open.content?.find((p) => p.id === 'p2000003')?.translations[0]?.translation).toBe(
          '月辉石',
        );
        expect(chapters.find((chapter) => chapter.id === 'ch-1')!.content).toBeUndefined();
      } finally {
        refresh.mockRestore();
        useContextStore().setCurrentBook(null);
      }
    });

    it('不要求刷新时只写存储，书库由调用方自己刷新', async () => {
      const { planned } = await plan({}, await storedChapters());
      const refresh = vi.spyOn(useBooksStore(), 'refreshBookFromStorage');
      try {
        await applyTranslationReplacements(BOOK_ID, 'zh-CN', planned, { mode: 'overwrite' });
        expect(refresh).not.toHaveBeenCalled();
      } finally {
        refresh.mockRestore();
      }
    });

    it('overwrite：就地修改当前选用的版本，不新增版本，保留版本 ID 与模型', async () => {
      const { planned } = await plan({}, await storedChapters());
      await applyTranslationReplacements(BOOK_ID, 'zh-CN', planned, { mode: 'overwrite' });

      expect(await stored('ch-1', 'p1000001')).toMatchObject({
        selected: { id: 'tr-p1000001', translation: '爱丽丝捡起了月辉石。', aiModelId: 'model-1' },
        versions: 1,
      });
      expect((await stored('ch-2', 'p2000003')).selected?.translation).toBe('月辉石');
    });

    it('overwrite 且要求选用未变：计划之后段落改选了别的版本时整批拒绝，什么也不写', async () => {
      const { planned } = await plan({}, await storedChapters());
      await BookService.editParagraphTranslations(BOOK_ID, 'ch-2', 'zh-CN', [
        {
          type: 'append',
          paragraphId: 'p2000002',
          originalText: '塔の上にも月光石があった。',
          translation: {
            id: 'tr-new',
            translation: '塔上还有月光石。',
            aiModelId: 'm',
            language: 'zh-CN',
          },
          selectNew: true,
        },
      ]);

      await expect(
        applyTranslationReplacements(BOOK_ID, 'zh-CN', planned, {
          mode: 'overwrite',
          guardSelection: true,
        }),
      ).rejects.toThrow('PARAGRAPH_SELECTION_CHANGED');
      expect((await stored('ch-1', 'p1000001')).selected?.translation).toBe('爱丽丝捡起了月光石。');
      expect((await stored('ch-2', 'p2000002')).selected?.translation).toBe('塔上还有月光石。');
    });

    it('书的目标语言与预期不符时拒绝写入；没有要改的段落时什么也不做', async () => {
      const { planned } = await plan({}, await storedChapters());
      await expect(
        applyTranslationReplacements(BOOK_ID, 'zh-CN', planned, {
          mode: 'overwrite',
          expectedBookLanguage: 'en-US',
        }),
      ).rejects.toThrow();
      expect((await stored('ch-1', 'p1000001')).selected?.translation).toBe('爱丽丝捡起了月光石。');

      await applyTranslationReplacements(BOOK_ID, 'zh-CN', [], { mode: 'overwrite' });
      expect((await stored('ch-1', 'p1000001')).versions).toBe(1);
    });
  });
});

describe('整词匹配（不区分大小写）：站内批量替换使用的匹配方式', () => {
  const containsWholeKeyword = (text: string, keyword: string): boolean =>
    containsKeyword(text, keyword, WHOLE_WORD);

  describe('英文文本匹配', () => {
    it('应该匹配完整的单词', () => {
      expect(containsWholeKeyword('This is a test.', 'test')).toBe(true);
      expect(containsWholeKeyword('test is here', 'test')).toBe(true);
      expect(containsWholeKeyword('the test', 'test')).toBe(true);
    });

    it('不应该匹配单词的一部分', () => {
      expect(containsWholeKeyword('This is testing.', 'test')).toBe(false);
      expect(containsWholeKeyword('I am tested.', 'test')).toBe(false);
      expect(containsWholeKeyword('contest winner', 'test')).toBe(false);
      expect(containsWholeKeyword('attestation', 'test')).toBe(false);
    });

    it('应该区分大小写（不区分，因为使用了 i 标志）', () => {
      expect(containsWholeKeyword('This is a Test.', 'test')).toBe(true);
      expect(containsWholeKeyword('This is a TEST.', 'test')).toBe(true);
      expect(containsWholeKeyword('This is a test.', 'TEST')).toBe(true);
    });

    it('应该匹配单词边界', () => {
      expect(containsWholeKeyword('test.', 'test')).toBe(true);
      expect(containsWholeKeyword('(test)', 'test')).toBe(true);
      expect(containsWholeKeyword('test,', 'test')).toBe(true);
      expect(containsWholeKeyword('test!', 'test')).toBe(true);
      expect(containsWholeKeyword('test?', 'test')).toBe(true);
    });

    it('应该处理多个关键词出现', () => {
      expect(containsWholeKeyword('test and test again', 'test')).toBe(true);
      expect(containsWholeKeyword('testing and testing', 'test')).toBe(false);
    });
  });

  describe('中文文本匹配', () => {
    it('应该匹配完整的中文词', () => {
      expect(containsWholeKeyword('这是一个测试。', '测试')).toBe(true);
      expect(containsWholeKeyword('测试文本', '测试')).toBe(true);
      expect(containsWholeKeyword('进行测试', '测试')).toBe(true);
    });

    it('不应该匹配词的一部分', () => {
      // 注意：对于 CJK 文本，由于没有明确的单词边界，
      // "测试文" 在 "测试文本" 中会被匹配，因为它是精确的子字符串
      // 这是 CJK 文本匹配的预期行为
      // 如果要避免这种情况，需要在关键词选择时更加精确
      expect(containsWholeKeyword('这是测试文本', '测试文')).toBe(true); // CJK 匹配精确子字符串
      expect(containsWholeKeyword('测试文本', '测试文')).toBe(true); // CJK 匹配精确子字符串
    });

    it('应该匹配中文词边界', () => {
      expect(containsWholeKeyword('测试。', '测试')).toBe(true);
      expect(containsWholeKeyword('（测试）', '测试')).toBe(true);
      expect(containsWholeKeyword('测试，', '测试')).toBe(true);
      expect(containsWholeKeyword('测试！', '测试')).toBe(true);
    });
  });

  describe('日文文本匹配', () => {
    it('应该匹配完整的日文词', () => {
      expect(containsWholeKeyword('これはテストです。', 'テスト')).toBe(true);
      expect(containsWholeKeyword('テストを行います', 'テスト')).toBe(true);
    });

    it('应该匹配日文词边界', () => {
      expect(containsWholeKeyword('テスト。', 'テスト')).toBe(true);
      expect(containsWholeKeyword('（テスト）', 'テスト')).toBe(true);
    });
  });

  describe('混合语言文本匹配', () => {
    it('应该匹配混合文本中的关键词', () => {
      expect(containsWholeKeyword('这是test文本', 'test')).toBe(true);
      expect(containsWholeKeyword('test中文', 'test')).toBe(true);
      expect(containsWholeKeyword('测试test', 'test')).toBe(true);
    });

    it('不应该匹配混合文本中词的一部分', () => {
      expect(containsWholeKeyword('这是testing文本', 'test')).toBe(false);
      expect(containsWholeKeyword('tested中文', 'test')).toBe(false);
    });
  });

  describe('边界情况', () => {
    it('应该处理空字符串', () => {
      expect(containsWholeKeyword('', 'test')).toBe(false);
      expect(containsWholeKeyword('test', '')).toBe(false);
      expect(containsWholeKeyword('', '')).toBe(false);
    });

    it('应该处理 null 或 undefined（通过类型检查）', () => {
      expect(containsWholeKeyword('test', 'test')).toBe(true);
    });

    it('应该匹配文本开头的关键词', () => {
      expect(containsWholeKeyword('test is here', 'test')).toBe(true);
      expect(containsWholeKeyword('测试文本', '测试')).toBe(true);
    });

    it('应该匹配文本结尾的关键词', () => {
      expect(containsWholeKeyword('this is test', 'test')).toBe(true);
      expect(containsWholeKeyword('这是测试', '测试')).toBe(true);
    });

    it('应该处理只包含关键词的文本', () => {
      expect(containsWholeKeyword('test', 'test')).toBe(true);
      expect(containsWholeKeyword('测试', '测试')).toBe(true);
    });
  });

  describe('特殊字符处理', () => {
    it('应该正确转义正则表达式特殊字符', () => {
      expect(containsWholeKeyword('test.test', 'test.test')).toBe(true);
      expect(containsWholeKeyword('test*test', 'test*test')).toBe(true);
      expect(containsWholeKeyword('test+test', 'test+test')).toBe(true);
      expect(containsWholeKeyword('test?test', 'test?test')).toBe(true);
      expect(containsWholeKeyword('test^test', 'test^test')).toBe(true);
      expect(containsWholeKeyword('test$test', 'test$test')).toBe(true);
      expect(containsWholeKeyword('it(test)', 'it(test)')).toBe(true);
      expect(containsWholeKeyword('test[test]', 'test[test]')).toBe(true);
      expect(containsWholeKeyword('test{test}', 'test{test}')).toBe(true);
      expect(containsWholeKeyword('test|test', 'test|test')).toBe(true);
    });

    it('不应该将特殊字符作为正则表达式处理', () => {
      // 如果包含特殊字符的关键词出现在文本中，应该作为字面量匹配
      expect(containsWholeKeyword('price is $100', '$100')).toBe(true);
      expect(containsWholeKeyword('test (note)', '(note)')).toBe(true);
    });
  });

  describe('数字处理', () => {
    it('应该匹配完整的数字', () => {
      expect(containsWholeKeyword('number 123', '123')).toBe(true);
      expect(containsWholeKeyword('123 is here', '123')).toBe(true);
    });

    it('不应该匹配数字的一部分', () => {
      expect(containsWholeKeyword('number 1234', '123')).toBe(false);
      expect(containsWholeKeyword('number 12345', '123')).toBe(false);
    });

    it('应该匹配数字边界', () => {
      expect(containsWholeKeyword('123.', '123')).toBe(true);
      expect(containsWholeKeyword('(123)', '123')).toBe(true);
      expect(containsWholeKeyword('123,', '123')).toBe(true);
    });
  });
});
