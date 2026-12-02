import './setup';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Chapter, Novel, Paragraph, Volume } from 'src/models/novel';
import {
  addChaptersToBook,
  createBookWithChapters,
  createEmptyVolume,
  deleteBook,
  describeBookOutline,
  linesToParagraphs,
  listLibraryBooks,
  listRecentBooksWithProgress,
  restoreDeletedBook,
  textToParagraphs,
} from 'src/services/agent-base/library/library';
import { isHttpUrl } from 'src/services/agent-base/library/book-info';
import { ChapterContentService } from 'src/services/chapter-content-service';
import { titleOriginal } from 'src/services/localization/title-edit';
import { useBooksStore } from 'src/stores/books';
import { useSettingsStore } from 'src/stores/settings';

const paragraph = (id: string, text: string, translated = false): Paragraph => ({
  id,
  text,
  selectedTranslationId: translated ? `t-${id}` : '',
  translations: translated ? [{ id: `t-${id}`, translation: '译文', aiModelId: '' }] : [],
});

const chapter = (id: string, content: Paragraph[]): Chapter => ({
  id,
  title: { original: `章 ${id}`, translation: { id: `ct-${id}`, translation: '', aiModelId: '' } },
  content,
  contentLoaded: true,
  createdAt: new Date('2026-01-01T00:00:00Z'),
  lastEdited: new Date('2026-01-01T00:00:00Z'),
});

const volume = (id: string, chapters: Chapter[]): Volume => ({
  id,
  title: { original: `卷 ${id}`, translation: { id: `vt-${id}`, translation: '', aiModelId: '' } },
  chapters,
});

describe('基底 · 书库（列出与描述书籍、建书、加章节、删书、移动章节）', () => {
  beforeEach(async () => {
    await useSettingsStore().loadSettings();
    await useBooksStore().loadBooks();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  /** 建一本书并返回书库里的那一份 */
  async function createBook(input: Partial<Parameters<typeof createBookWithChapters>[0]> = {}) {
    const result = await createBookWithChapters({
      title: '测试书',
      targetLanguage: 'zh-CN',
      ...input,
    });
    if (!result.ok) throw new Error(result.reason);
    return result.book;
  }

  describe('正文转段落与卷', () => {
    it('每一行是一个段落：空行、行首缩进与行尾空白原样保留，Windows 换行按一行处理', () => {
      expect(textToParagraphs('一。\r\n\r\n　二。 \n').map((p) => p.text)).toEqual([
        '一。',
        '',
        '　二。 ',
        '',
      ]);
    });

    it('没有任何文字的正文不产生段落', () => {
      expect(textToParagraphs('')).toEqual([]);
      expect(textToParagraphs(' \n\n ')).toEqual([]);
    });

    it('已经分好段的逐条作为段落，空字符串即空行', () => {
      expect(linesToParagraphs(['　甲', '', '乙']).map((p) => p.text)).toEqual(['　甲', '', '乙']);
    });

    it('新卷：标题去掉首尾空白；没有标题时用界面语言的默认卷名', () => {
      const named = createEmptyVolume(' 第一卷 ');
      expect(titleOriginal(named.title)).toBe('第一卷');
      expect(named.chapters).toEqual([]);

      const unnamed = createEmptyVolume('  ');
      expect(titleOriginal(unnamed.title).length).toBeGreaterThan(0);
      expect(unnamed.id).not.toBe(named.id);
    });

    it('来源网址只接受 http / https', () => {
      expect(isHttpUrl('https://example.com/n/1')).toBe(true);
      expect(isHttpUrl('http://example.com')).toBe(true);
      expect(isHttpUrl('javascript:alert(1)')).toBe(false);
      expect(isHttpUrl('file:///etc/passwd')).toBe(false);
      expect(isHttpUrl('not a url')).toBe(false);
    });
  });

  describe('建书', () => {
    it('只有书名时建一本没有卷的书，并立即出现在书库里', async () => {
      const result = await createBookWithChapters({ title: '月下旅人', targetLanguage: 'zh-TW' });
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.book.title).toBe('月下旅人');
      expect(result.book.targetLanguage).toBe('zh-TW');
      expect(result.book.volumes).toEqual([]);
      expect(result.book.author).toBeUndefined();
      expect(result.book.webUrl).toBeUndefined();
      expect(useBooksStore().getBookById(result.book.id)?.title).toBe('月下旅人');
    });

    it('作者与简介去掉首尾空白（空的不写入），标签去掉空项与重复项，来源网址存成列表', async () => {
      const book = await createBook({
        author: ' 作者 ',
        description: '  ',
        tags: ['奇幻', ' 奇幻 ', '', 3],
        webUrl: 'https://example.com/n/1',
      });
      expect(book.author).toBe('作者');
      expect(book.description).toBeUndefined();
      expect(book.tags).toEqual(['奇幻']);
      expect(book.webUrl).toEqual(['https://example.com/n/1']);
    });

    it('界面表单的建书：别名去掉空项与重复项，多个来源网址合并去重，封面原样保存', async () => {
      const created = await createBookWithChapters({
        title: '表单建书',
        targetLanguage: 'en-US',
        alternateTitles: [' 别名 ', '', '别名', 'Alias'],
        webUrl: 'https://example.com/a',
        webUrls: ['https://example.com/a', ' https://example.com/b '],
        cover: { url: 'https://example.com/cover.png' },
      });
      expect(created.ok).toBe(true);
      if (!created.ok) return;
      expect(created.book).toMatchObject({
        targetLanguage: 'en-US',
        alternateTitles: ['别名', 'Alias'],
        webUrl: ['https://example.com/a', 'https://example.com/b'],
        cover: { url: 'https://example.com/cover.png' },
      });
      expect(
        await createBookWithChapters({
          title: '网址不对',
          targetLanguage: 'zh-CN',
          webUrls: ['https://example.com/a', 'ftp://example.com/b'],
        }),
      ).toEqual({ ok: false, reason: 'INVALID_WEB_URL' });
    });

    it('给了章节时建一卷放进去：正文落盘，章节带上来源网址', async () => {
      const book = await createBook({
        volumeTitle: '第一卷',
        chapters: [
          { title: '第一章', text: '一。\n二。', webUrl: 'https://example.com/n/1/1' },
          { title: '第二章', paragraphs: ['甲', '', '乙'] },
        ],
      });
      expect(book.volumes).toHaveLength(1);
      expect(titleOriginal(book.volumes![0]!.title)).toBe('第一卷');
      const [first, second] = book.volumes![0]!.chapters!;
      expect(first!.webUrl).toBe('https://example.com/n/1/1');
      expect(second!.webUrl).toBeUndefined();
      const firstText = await ChapterContentService.loadChapterContent(first!.id);
      expect(firstText?.map((p) => p.text)).toEqual(['一。', '二。']);
      const secondText = await ChapterContentService.loadChapterContent(second!.id);
      expect(secondText?.map((p) => p.text)).toEqual(['甲', '', '乙']);
    });

    it('段落数组为空时用 text', async () => {
      const book = await createBook({
        chapters: [{ title: '第一章', paragraphs: [], text: '正文' }],
      });
      const chapterId = book.volumes![0]!.chapters![0]!.id;
      const stored = await ChapterContentService.loadChapterContent(chapterId);
      expect(stored?.map((p) => p.text)).toEqual(['正文']);
    });

    it('书名为空、来源网址不是 http(s)、章节不合格时不建书，按这个顺序报出原因', async () => {
      const before = useBooksStore().books.length;
      expect(
        await createBookWithChapters({
          title: '',
          targetLanguage: 'zh-CN',
          webUrl: 'javascript:alert(1)',
        }),
      ).toEqual({ ok: false, reason: 'TITLE_REQUIRED' });
      expect(
        await createBookWithChapters({
          title: '书',
          targetLanguage: 'zh-CN',
          webUrl: 'javascript:alert(1)',
          chapters: [],
        }),
      ).toEqual({ ok: false, reason: 'INVALID_WEB_URL' });
      expect(
        await createBookWithChapters({ title: '书', targetLanguage: 'zh-CN', chapters: [] }),
      ).toEqual({ ok: false, reason: 'INVALID_CHAPTERS' });
      expect(useBooksStore().books).toHaveLength(before);
    });

    it('章节逐个检查，先遇到哪一种问题就报哪一种', async () => {
      const noTitle = { title: '', text: '正文' };
      const noText = { title: '第一章' };
      const badUrl = { title: '第一章', text: '正文', webUrl: 'file:///etc/passwd' };
      const create = (chapters: Array<{ title: string; text?: string; webUrl?: string }>) =>
        createBookWithChapters({ title: '书', targetLanguage: 'zh-CN', chapters });
      expect(await create([noTitle])).toEqual({ ok: false, reason: 'INVALID_CHAPTERS' });
      expect(await create([noText])).toEqual({ ok: false, reason: 'INVALID_CHAPTERS' });
      expect(await create([badUrl, noTitle])).toEqual({ ok: false, reason: 'INVALID_WEB_URL' });
      expect(await create([noTitle, badUrl])).toEqual({ ok: false, reason: 'INVALID_CHAPTERS' });
    });
  });

  describe('加章节', () => {
    it('没有指定卷时加到最后一卷；书没有卷时新建一卷', async () => {
      const book = await createBook();
      const first = await addChaptersToBook(book, { chapters: [{ title: '第一章', text: '一' }] });
      expect(first.ok).toBe(true);
      if (!first.ok) return;
      expect(first.chapters.map((ch) => titleOriginal(ch.title))).toEqual(['第一章']);
      expect(first.chapters[0]!.content).toHaveLength(1);

      const live = useBooksStore().getBookById(book.id)!;
      expect(live.volumes).toHaveLength(1);
      expect(live.volumes![0]!.id).toBe(first.volumeId);

      const second = await addChaptersToBook(live, {
        chapters: [{ title: '第二章', text: '二' }],
      });
      expect(second.ok && second.volumeId).toBe(first.volumeId);
      const chapters = useBooksStore().getBookById(book.id)!.volumes![0]!.chapters!;
      expect(chapters.map((ch) => titleOriginal(ch.title))).toEqual(['第一章', '第二章']);
    });

    it('按卷标题找卷，找不到就新建；按卷 ID 找不到则报错且不写入', async () => {
      const book = await createBook({
        volumeTitle: '第一卷',
        chapters: [{ title: '第一章', text: '一' }],
      });
      const existingVolumeId = book.volumes![0]!.id;

      const sameTitle = await addChaptersToBook(book, {
        volumeTitle: '第一卷',
        chapters: [{ title: '第二章', text: '二' }],
      });
      expect(sameTitle.ok && sameTitle.volumeId).toBe(existingVolumeId);

      const newTitle = await addChaptersToBook(useBooksStore().getBookById(book.id)!, {
        volumeTitle: '第二卷',
        chapters: [{ title: '第三章', text: '三' }],
      });
      expect(newTitle.ok && newTitle.volumeId).not.toBe(existingVolumeId);
      expect(useBooksStore().getBookById(book.id)!.volumes).toHaveLength(2);

      const missing = await addChaptersToBook(useBooksStore().getBookById(book.id)!, {
        volumeId: 'no-such-volume',
        chapters: [{ title: '第四章', text: '四' }],
      });
      expect(missing).toEqual({
        ok: false,
        reason: 'VOLUME_NOT_FOUND',
        volumeId: 'no-such-volume',
      });
      expect(
        useBooksStore()
          .getBookById(book.id)!
          .volumes!.flatMap((vol) => vol.chapters ?? []),
      ).toHaveLength(3);
    });

    it('章节不合格或来源网址不是 http(s) 时不写入', async () => {
      const book = await createBook();
      expect(await addChaptersToBook(book, { chapters: [] })).toEqual({
        ok: false,
        reason: 'INVALID_CHAPTERS',
      });
      expect(
        await addChaptersToBook(book, {
          chapters: [{ title: '第一章', text: '一', webUrl: 'not a url' }],
        }),
      ).toEqual({ ok: false, reason: 'INVALID_WEB_URL' });
      expect(useBooksStore().getBookById(book.id)!.volumes).toEqual([]);
    });
  });

  describe('删书', () => {
    it('删掉书库里的书并带回书名；书不存在时报出原因', async () => {
      const book = await createBook({ title: '要删的书' });
      expect(await deleteBook(book.id)).toEqual({ ok: true, title: '要删的书' });
      expect(useBooksStore().getBookById(book.id)).toBeUndefined();
      expect(await deleteBook(book.id)).toEqual({ ok: false, reason: 'BOOK_NOT_FOUND' });
    });

    it('撤销删书：把删除前留下的书放回书库；书库里已有这本书时不写入', async () => {
      const book = await createBook({ title: '删了又恢复' });
      const copy = structuredClone(book);
      await deleteBook(book.id);
      expect(await restoreDeletedBook(copy)).toBe(true);
      expect(useBooksStore().getBookById(book.id)?.title).toBe('删了又恢复');
      expect(await restoreDeletedBook({ ...copy, title: '不该覆盖' })).toBe(false);
      expect(useBooksStore().getBookById(book.id)?.title).toBe('删了又恢复');
    });
  });

  describe('列出书籍', () => {
    it('列出书库里的全部书', async () => {
      const a = await createBook({ title: '甲' });
      const b = await createBook({ title: '乙' });
      expect(
        listLibraryBooks()
          .map((book) => book.id)
          .sort(),
      ).toEqual([a.id, b.id].sort());
    });

    it('带进度时只列最近编辑的若干本，最近的在前，并说明省略了几本', async () => {
      const old = await createBook({
        title: '旧',
        chapters: [{ title: '第一章', text: '一\n二' }],
      });
      const recent = await createBook({ title: '新', targetLanguage: 'en-US' });
      await useBooksStore().updateBook(old.id, { lastEdited: new Date('2020-01-01T00:00:00Z') });
      await useBooksStore().updateBook(recent.id, {
        lastEdited: new Date('2030-01-01T00:00:00Z'),
      });

      const all = await listRecentBooksWithProgress(10, { latestCount: 2 });
      expect(all.books.map((entry) => entry.book.id)).toEqual([recent.id, old.id]);
      expect(all.omittedCount).toBe(0);
      expect(all.books[0]!.targetLanguage).toBe('en-US');
      expect(all.books[1]!.progress.summary.untranslatedChapters).toBe(1);
      expect(all.books[1]!.progress.latest).toHaveLength(1);

      const limited = await listRecentBooksWithProgress(1, { latestCount: 2 });
      expect(limited.books.map((entry) => entry.book.id)).toEqual([recent.id]);
      expect(limited.omittedCount).toBe(1);
    });
  });

  describe('一本书的目录', () => {
    const book = {
      volumes: [
        volume('v1', [
          chapter('c1', [paragraph('p1', '一', true)]),
          chapter('c2', [paragraph('p2', '二')]),
        ]),
        volume('v2', [chapter('c3', [paragraph('p3', '三')]), chapter('c4', [])]),
      ],
    } satisfies Pick<Novel, 'volumes'>;
    const base = {
      recentCount: 0,
      limit: 0,
      includeChapters: true,
      includeStats: true,
      fromFirstUnfinished: false,
    };
    const listed = (outline: Awaited<ReturnType<typeof describeBookOutline>>) =>
      outline.ok ? [...outline.listedChapterIds] : outline.reason;

    it('默认列出全部章节并统计各章进度', async () => {
      const outline = await describeBookOutline(book, 'zh-CN', base);
      expect(listed(outline)).toEqual(['c1', 'c2', 'c3', 'c4']);
      if (!outline.ok) return;
      expect(outline.truncated).toBe(false);
      expect(outline.progress?.get('c1')).toMatchObject({ total: 1, translated: 1 });
      expect(outline.progress?.get('c2')).toMatchObject({ total: 1, translated: 0 });
    });

    it('不要进度时不读正文；不列章节时一个也不列', async () => {
      const scan = vi.spyOn(ChapterContentService, 'loadChapterContentsBatch');
      const noStats = await describeBookOutline(book, 'zh-CN', { ...base, includeStats: false });
      expect(noStats.ok && noStats.progress).toBeNull();
      expect(scan).not.toHaveBeenCalled();

      const noChapters = await describeBookOutline(book, 'zh-CN', {
        ...base,
        includeChapters: false,
      });
      expect(listed(noChapters)).toEqual([]);
    });

    it('限定某一卷；卷不存在时报出原因', async () => {
      expect(listed(await describeBookOutline(book, 'zh-CN', { ...base, volumeId: 'v2' }))).toEqual(
        ['c3', 'c4'],
      );
      expect(await describeBookOutline(book, 'zh-CN', { ...base, volumeId: 'nope' })).toEqual({
        ok: false,
        reason: 'VOLUME_NOT_FOUND',
      });
    });

    it('只取末尾若干章；limit 从选中的章节开头截取并标出还有更多', async () => {
      expect(listed(await describeBookOutline(book, 'zh-CN', { ...base, recentCount: 2 }))).toEqual(
        ['c3', 'c4'],
      );
      const limited = await describeBookOutline(book, 'zh-CN', { ...base, limit: 3 });
      expect(listed(limited)).toEqual(['c1', 'c2', 'c3']);
      expect(limited.ok && limited.truncated).toBe(true);
      const exact = await describeBookOutline(book, 'zh-CN', { ...base, limit: 4 });
      expect(exact.ok && exact.truncated).toBe(false);
    });

    it('从第一个没译完的章节开始列：不要进度时仍读正文来定位，但不带回进度', async () => {
      const outline = await describeBookOutline(book, 'zh-CN', {
        ...base,
        includeStats: false,
        fromFirstUnfinished: true,
        limit: 1,
      });
      expect(listed(outline)).toEqual(['c2']);
      expect(outline.ok && outline.truncated).toBe(true);
      expect(outline.ok && outline.progress).toBeNull();

      const allDone = {
        volumes: [volume('v1', [chapter('c1', [paragraph('p1', '一', true)])])],
      };
      expect(
        listed(await describeBookOutline(allDone, 'zh-CN', { ...base, fromFirstUnfinished: true })),
      ).toEqual([]);
    });
  });
});
