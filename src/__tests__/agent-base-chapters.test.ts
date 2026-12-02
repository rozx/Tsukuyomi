import './setup';
import { beforeEach, describe, expect, it } from 'vitest';
import type { Chapter, Novel, Paragraph, Volume } from 'src/models/novel';
import { listBookChapters } from 'src/utils/book-chapters';
import {
  addVolumeToBook,
  countLoadedChapterStats,
  findAdjacentChapter,
  moveBookChapters,
  pickVolumes,
  readChapterPage,
  removeChapterFromBook,
  removeVolumeFromBook,
  replaceChapterOriginalText,
  selectChapterParagraphs,
} from 'src/services/agent-base/chapters/chapters';
import { ChapterContentService } from 'src/services/chapter-content-service';
import { BookService } from 'src/services/book-service';
import { useBooksStore } from 'src/stores/books';

/**
 * 章节的读取（章节列表、按卷取章节、相邻章节、分页读正文）与移动只在基底写一次，
 * 站内工具（list_chapters、get_chapter_info、get_previous_chapter、move_chapters 等）经由这里。
 */

const now = new Date(0);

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

function chapter(id: string, content?: Paragraph[]): Chapter {
  return {
    id,
    title: { original: id, translation: { id: `t-${id}`, translation: '', aiModelId: '' } },
    ...(content ? { content, contentLoaded: true } : {}),
    createdAt: now,
    lastEdited: now,
  };
}

function volume(id: string, chapters: Chapter[]): Volume {
  return {
    id,
    title: { original: id, translation: { id: `t-${id}`, translation: '', aiModelId: '' } },
    chapters,
  };
}

function book(volumes: Volume[] | undefined): Pick<Novel, 'volumes'> {
  return volumes ? { volumes } : {};
}

const ids = (chapters: readonly Chapter[]) => chapters.map((item) => item.id);

describe('基底 · 章节的读取', () => {
  describe('章节列表', () => {
    it('按卷章顺序列出全部章节；没有卷、卷里没有章节时为空', () => {
      expect(
        ids(
          listBookChapters(
            book([volume('v1', [chapter('a'), chapter('b')]), volume('v2', [chapter('c')])]),
          ),
        ),
      ).toEqual(['a', 'b', 'c']);
      expect(listBookChapters(book(undefined))).toEqual([]);
      expect(listBookChapters(book([{ id: 'v', title: 'v' }]))).toEqual([]);
    });

    it('旧数据里空的卷、空的章节项跳过', () => {
      const broken = [
        null,
        { id: 'v1', title: 'v1', chapters: [null, chapter('a')] },
      ] as unknown as Volume[];
      expect(ids(listBookChapters(book(broken)))).toEqual(['a']);
    });

    it('按卷取：只给出指定的卷，按书里的顺序，不存在的 ID 忽略', () => {
      const novel = book([volume('v1', []), volume('v2', []), volume('v3', [])]);
      expect(pickVolumes(novel, ['v3', 'missing', 'v1']).map((item) => item.id)).toEqual([
        'v1',
        'v3',
      ]);
      expect(pickVolumes(book(undefined), ['v1'])).toEqual([]);
    });
  });

  describe('相邻章节', () => {
    const novel = book([
      volume('v1', [chapter('a'), chapter('b')]),
      volume('v2', []),
      volume('v3', [chapter('c')]),
    ]);

    it('同一卷里取前一章 / 后一章，带上所在的卷', () => {
      expect(findAdjacentChapter(novel, 'b', 'previous')).toMatchObject({
        chapter: { id: 'a' },
        volume: { id: 'v1' },
      });
      expect(findAdjacentChapter(novel, 'a', 'next')).toMatchObject({
        chapter: { id: 'b' },
        volume: { id: 'v1' },
      });
    });

    it('跨卷时跳过空卷', () => {
      expect(findAdjacentChapter(novel, 'b', 'next')).toMatchObject({
        chapter: { id: 'c' },
        volume: { id: 'v3' },
      });
      expect(findAdjacentChapter(novel, 'c', 'previous')).toMatchObject({
        chapter: { id: 'b' },
        volume: { id: 'v1' },
      });
    });

    it('第一章没有前一章、最后一章没有后一章、章节不存在时为 null', () => {
      expect(findAdjacentChapter(novel, 'a', 'previous')).toBeNull();
      expect(findAdjacentChapter(novel, 'c', 'next')).toBeNull();
      expect(findAdjacentChapter(novel, 'missing', 'next')).toBeNull();
    });
  });

  describe('段落数与翻译进度', () => {
    it('段落数含空段落；要翻译的与已译的不计空段落，按目标语言选用的译文算', () => {
      const loaded = chapter('a', [
        paragraph('p1', '一', '译一'),
        paragraph('p2', '   '),
        paragraph('p3', '三'),
      ]);
      expect(countLoadedChapterStats(loaded, 'zh-CN')).toEqual({
        paragraphCount: 3,
        translatableCount: 2,
        translatedCount: 1,
      });
      expect(countLoadedChapterStats(loaded, 'en-US')).toEqual({
        paragraphCount: 3,
        translatableCount: 2,
        translatedCount: 0,
      });
    });

    it('正文没有加载时都是 0，不去读存储', () => {
      expect(countLoadedChapterStats(chapter('a'), 'zh-CN')).toEqual({
        paragraphCount: 0,
        translatableCount: 0,
        translatedCount: 0,
      });
    });
  });

  describe('分页读正文', () => {
    const content = Array.from({ length: 5 }, (_, index) =>
      paragraph(`p${index}`, `第 ${index} 段`, index < 2 ? `译 ${index}` : undefined),
    );
    const pageIds = (page: { paragraphs: Paragraph[] }) => page.paragraphs.map((item) => item.id);

    it('按 offset / limit 取一页，并给出整章的统计、这一页的起止与是否还有', async () => {
      const page = await readChapterPage(chapter('a', content), 'zh-CN', { offset: 1, limit: 2 });
      expect(pageIds(page)).toEqual(['p1', 'p2']);
      expect(page).toMatchObject({
        stats: { paragraphCount: 5, translatableCount: 5, translatedCount: 2 },
        offset: 1,
        end: 3,
        hasMore: true,
      });
    });

    it('最后一页没有更多；offset 超出时停在末尾，返回空页', async () => {
      const last = await readChapterPage(chapter('a', content), 'zh-CN', { offset: 3, limit: 10 });
      expect(pageIds(last)).toEqual(['p3', 'p4']);
      expect(last).toMatchObject({ offset: 3, end: 5, hasMore: false });

      const beyond = await readChapterPage(chapter('a', content), 'zh-CN', {
        offset: 9,
        limit: 10,
      });
      expect(beyond).toMatchObject({ paragraphs: [], offset: 5, end: 5, hasMore: false });
    });

    describe('正文不在内存里', () => {
      beforeEach(async () => {
        await useBooksStore().loadBooks();
        await useBooksStore().addBook({
          id: 'book-chapters-1',
          title: '章节测试书',
          targetLanguage: 'zh-CN',
          createdAt: now,
          lastEdited: now,
          volumes: [volume('v1', [chapter('stored', content)])],
        });
      });

      it('从存储读取，不改动传入的章节', async () => {
        const unloaded = (await BookService.getBookById('book-chapters-1'))!.volumes![0]!
          .chapters![0]!;
        expect(unloaded.content).toBeUndefined();
        const page = await readChapterPage(unloaded, 'zh-CN', { offset: 0, limit: 2 });
        expect(pageIds(page)).toEqual(['p0', 'p1']);
        expect(page.stats.paragraphCount).toBe(5);
        expect(unloaded.content).toBeUndefined();
      });

      it('存储里也没有正文时是空章节', async () => {
        const page = await readChapterPage(chapter('nowhere'), 'zh-CN', { offset: 0, limit: 2 });
        expect(page).toMatchObject({
          stats: { paragraphCount: 0, translatableCount: 0, translatedCount: 0 },
          paragraphs: [],
          offset: 0,
          end: 0,
          hasMore: false,
        });
      });
    });
  });
});

describe('基底 · 按条件取一章里的段落', () => {
  const content = [
    paragraph('p0', 'Alice は窓を開けた。', '爱丽丝推开了窗。'),
    paragraph('p1', ''),
    paragraph('p2', '月光石が輝く。'),
    paragraph('p3', '  '),
    paragraph('p4', '鐘の音。', 'The Bell 响了。'),
    paragraph('p5', 'alice は笑った。'),
  ];
  const picked = (filter: Parameters<typeof selectChapterParagraphs>[2]) => {
    const selection = selectChapterParagraphs(content, 'zh-CN', filter);
    return { ...selection, entries: selection.entries.map((entry) => entry.index) };
  };

  it('从起点起按阅读顺序取 limit 段，带上各自在整章里的下标与下一次的起点', () => {
    const selection = selectChapterParagraphs(content, 'zh-CN', { startIndex: 1, limit: 2 });
    expect(selection.entries).toEqual([
      { index: 1, paragraph: content[1] },
      { index: 2, paragraph: content[2] },
    ]);
    expect(selection.hasMore).toBe(true);
    expect(selection.nextStartIndex).toBe(3);
  });

  it('取完时没有更多，也没有下一次的起点；起点超出章末时为空', () => {
    expect(picked({ startIndex: 4, limit: 10 })).toEqual({
      entries: [4, 5],
      hasMore: false,
      nextStartIndex: null,
    });
    expect(picked({ startIndex: 99, limit: 10 })).toEqual({
      entries: [],
      hasMore: false,
      nextStartIndex: null,
    });
  });

  it('skipEmpty：空段落不占名额，下一次的起点是最后一段之后', () => {
    expect(picked({ startIndex: 0, limit: 2, skipEmpty: true })).toEqual({
      entries: [0, 2],
      hasMore: true,
      nextStartIndex: 3,
    });
  });

  it('关键词：原文或目标语言下选用的译文里出现即算，不区分大小写', () => {
    expect(picked({ startIndex: 0, limit: 10, keyword: 'ALICE' }).entries).toEqual([0, 5]);
    expect(picked({ startIndex: 0, limit: 10, keyword: 'bell' }).entries).toEqual([4]);
    expect(picked({ startIndex: 0, limit: 10, keyword: '爱丽丝' }).entries).toEqual([0]);
    expect(picked({ startIndex: 0, limit: 10, keyword: '不存在' }).entries).toEqual([]);
  });

  it('关键词只看目标语言的译文', () => {
    const selection = selectChapterParagraphs(content, 'en-US', {
      startIndex: 0,
      limit: 10,
      keyword: '爱丽丝',
    });
    expect(selection.entries).toEqual([]);
  });

  it('关键词与起点、数量一起用：起点之前的命中不算', () => {
    expect(picked({ startIndex: 1, limit: 1, keyword: 'alice' })).toEqual({
      entries: [5],
      hasMore: false,
      nextStartIndex: null,
    });
  });

  it('fuzzy：写法略有出入也算命中，仍按阅读顺序', () => {
    expect(
      picked({ startIndex: 0, limit: 10, keyword: '月光右が輝く', fuzzy: true }).entries,
    ).toEqual([2]);
    expect(picked({ startIndex: 0, limit: 10, keyword: '月光右が輝く' }).entries).toEqual([]);
  });

  it('fromEnd：取符合条件的最后 limit 段，仍按阅读顺序；不看起点，也不给下一次的起点', () => {
    expect(picked({ startIndex: 4, limit: 2, fromEnd: true, skipEmpty: true })).toEqual({
      entries: [4, 5],
      hasMore: true,
      nextStartIndex: null,
    });
    expect(picked({ startIndex: 0, limit: 10, fromEnd: true }).hasMore).toBe(false);
  });

  it('空关键词不筛选', () => {
    expect(picked({ startIndex: 0, limit: 10, keyword: '' }).entries).toEqual([0, 1, 2, 3, 4, 5]);
  });
});

describe('基底 · 移动章节', () => {
  const BOOK_ID = 'book-chapters-move';
  const layout = () =>
    (useBooksStore().getBookById(BOOK_ID)?.volumes ?? []).map((item) => [
      item.id,
      (item.chapters ?? []).map((ch) => ch.id),
    ]);

  beforeEach(async () => {
    await useBooksStore().loadBooks();
    await useBooksStore().addBook({
      id: BOOK_ID,
      title: '移动测试书',
      targetLanguage: 'zh-CN',
      createdAt: now,
      lastEdited: now,
      volumes: [
        volume('v1', [chapter('a', []), chapter('b', []), chapter('c', [])]),
        volume('v2', [chapter('d', [])]),
      ],
    });
  });

  it('移动并写入书库，返回各章的新位置与移动之后书库里的书', async () => {
    const result = await moveBookChapters(BOOK_ID, {
      chapterIds: ['c', 'a'],
      beforeChapterId: 'd',
    });
    if (!result.ok) throw new Error(result.code);
    expect(result).toMatchObject({
      targetVolumeId: 'v2',
      createdVolume: false,
      unchanged: false,
      moved: [
        { chapterId: 'c', fromVolumeId: 'v1', toVolumeId: 'v2', index: 0 },
        { chapterId: 'a', fromVolumeId: 'v1', toVolumeId: 'v2', index: 1 },
      ],
    });
    expect(layout()).toEqual([
      ['v1', ['b']],
      ['v2', ['c', 'a', 'd']],
    ]);
    expect(result.book?.volumes?.[1]?.chapters?.map((ch) => ch.id)).toEqual(['c', 'a', 'd']);
    const stored = await BookService.getBookById(BOOK_ID);
    expect(stored?.volumes?.[1]?.chapters?.map((ch) => ch.id)).toEqual(['c', 'a', 'd']);
  });

  it('顺序没有变化时不写入，仍给出书库里的书', async () => {
    const before = useBooksStore().getBookById(BOOK_ID)?.lastEdited;
    const result = await moveBookChapters(BOOK_ID, { chapterIds: ['a'], beforeChapterId: 'b' });
    expect(result).toMatchObject({ ok: true, unchanged: true });
    expect(result.ok && result.book?.id).toBe(BOOK_ID);
    expect(useBooksStore().getBookById(BOOK_ID)?.lastEdited).toEqual(before);
  });

  it('失败时只给原因与出问题的 ID，不写入', async () => {
    expect(await moveBookChapters('missing-book', { chapterIds: ['a'] })).toEqual({
      ok: false,
      code: 'BOOK_NOT_FOUND',
      id: 'missing-book',
    });
    expect(
      await moveBookChapters(BOOK_ID, { chapterIds: ['a', 'zz'], targetVolumeId: 'v2' }),
    ).toEqual({
      ok: false,
      code: 'CHAPTER_NOT_FOUND',
      id: 'zz',
    });
    expect(layout()).toEqual([
      ['v1', ['a', 'b', 'c']],
      ['v2', ['d']],
    ]);
  });
});

describe('基底 · 卷章的增删（界面的目录操作）', () => {
  const BOOK_ID = 'book-chapters-structure';
  const layout = () =>
    (useBooksStore().getBookById(BOOK_ID)?.volumes ?? []).map((item) => [
      item.id,
      (item.chapters ?? []).map((ch) => ch.id),
    ]);

  beforeEach(async () => {
    await useBooksStore().loadBooks();
    await useBooksStore().addBook({
      id: BOOK_ID,
      title: '目录测试书',
      targetLanguage: 'zh-CN',
      createdAt: now,
      lastEdited: now,
      volumes: [
        volume('v1', [chapter('a', [paragraph('a-p0', '正文')]), chapter('b', [])]),
        volume('v2', [chapter('c', [])]),
      ],
    });
  });

  it('新建一卷加到末尾：标题去掉首尾空白，返回新卷', async () => {
    const result = await addVolumeToBook(BOOK_ID, '  第三卷 ');
    if (!result.ok) throw new Error(result.code);
    expect(result.volume.title).toMatchObject({ original: '第三卷' });
    expect(result.volume.chapters).toEqual([]);
    expect(layout()).toEqual([
      ['v1', ['a', 'b']],
      ['v2', ['c']],
      [result.volume.id, []],
    ]);
    const stored = await BookService.getBookById(BOOK_ID);
    expect(stored?.volumes?.length).toBe(3);
  });

  it('新建一卷：标题为空或书不在书库里时不写入', async () => {
    expect(await addVolumeToBook(BOOK_ID, '   ')).toEqual({ ok: false, code: 'TITLE_REQUIRED' });
    expect(await addVolumeToBook('missing-book', '卷')).toEqual({
      ok: false,
      code: 'BOOK_NOT_FOUND',
    });
    expect(layout().length).toBe(2);
  });

  it('删除一章：只动它所在的卷，返回被删的章节与所在的卷，正文一并删除', async () => {
    const result = await removeChapterFromBook(BOOK_ID, 'a');
    if (!result.ok) throw new Error(result.code);
    expect(result.chapter.id).toBe('a');
    expect(result.volumeId).toBe('v1');
    expect(layout()).toEqual([
      ['v1', ['b']],
      ['v2', ['c']],
    ]);
    expect(await ChapterContentService.loadChapterContent('a')).toBeUndefined();
  });

  it('删除一章：章节或书不存在时不写入', async () => {
    const before = useBooksStore().getBookById(BOOK_ID)?.lastEdited;
    expect(await removeChapterFromBook(BOOK_ID, 'zz')).toEqual({
      ok: false,
      code: 'CHAPTER_NOT_FOUND',
    });
    expect(await removeChapterFromBook('missing-book', 'a')).toEqual({
      ok: false,
      code: 'BOOK_NOT_FOUND',
    });
    expect(useBooksStore().getBookById(BOOK_ID)?.lastEdited).toEqual(before);
  });

  it('删除一卷：连同卷里的章节，返回被删的卷；卷或书不存在时不写入', async () => {
    const result = await removeVolumeFromBook(BOOK_ID, 'v1');
    if (!result.ok) throw new Error(result.code);
    expect(result.volume.id).toBe('v1');
    expect(layout()).toEqual([['v2', ['c']]]);
    expect(await removeVolumeFromBook(BOOK_ID, 'v1')).toEqual({
      ok: false,
      code: 'VOLUME_NOT_FOUND',
    });
    expect(await removeVolumeFromBook('missing-book', 'v2')).toEqual({
      ok: false,
      code: 'BOOK_NOT_FOUND',
    });
  });
});

describe('基底 · 改写一章的原文（界面的原文编辑）', () => {
  const BOOK_ID = 'book-chapters-original';

  beforeEach(async () => {
    await useBooksStore().loadBooks();
    await useBooksStore().addBook({
      id: BOOK_ID,
      title: '原文编辑测试书',
      targetLanguage: 'zh-CN',
      createdAt: now,
      lastEdited: now,
      volumes: [
        volume('v1', [
          chapter('a', [paragraph('p1', '第一段', '译文一'), paragraph('p2', '第二段', '译文二')]),
        ]),
      ],
    });
  });

  it('每一行是一个段落：原文没变的段落保留 ID 与译文，新增的行是没有译文的新段落', async () => {
    const result = await replaceChapterOriginalText(BOOK_ID, 'a', '第一段\n插入的一行\n第二段');
    if (!result.ok) throw new Error(result.code);
    expect(result.paragraphs.map((item) => item.text)).toEqual(['第一段', '插入的一行', '第二段']);
    expect(result.paragraphs[0]).toMatchObject({ id: 'p1', selectedTranslationId: 'tr-p1' });
    expect(result.paragraphs[2]).toMatchObject({ id: 'p2', selectedTranslationId: 'tr-p2' });
    expect(result.paragraphs[1]!.translations).toEqual([]);
    expect(new Set(result.paragraphs.map((item) => item.id)).size).toBe(3);

    const saved = await ChapterContentService.loadChapterContent('a');
    expect(saved?.map((item) => item.text)).toEqual(['第一段', '插入的一行', '第二段']);
    // 带回的卷章结构里这一章带着新正文（界面据此更新正在看的章节）
    const updated = result.volumes
      .flatMap((item) => item.chapters ?? [])
      .find((ch) => ch.id === 'a');
    expect(updated?.content?.length).toBe(3);
  });

  it('空行保留为空段落；删掉的行连同译文一起去掉', async () => {
    const result = await replaceChapterOriginalText(BOOK_ID, 'a', '第二段\n');
    if (!result.ok) throw new Error(result.code);
    expect(result.paragraphs.map((item) => item.text)).toEqual(['第二段', '']);
    expect(result.paragraphs[0]).toMatchObject({ id: 'p2' });
  });

  it('章节或书不存在时不写入', async () => {
    expect(await replaceChapterOriginalText(BOOK_ID, 'zz', '文字')).toEqual({
      ok: false,
      code: 'CHAPTER_NOT_FOUND',
    });
    expect(await replaceChapterOriginalText('missing-book', 'a', '文字')).toEqual({
      ok: false,
      code: 'BOOK_NOT_FOUND',
    });
  });
});
