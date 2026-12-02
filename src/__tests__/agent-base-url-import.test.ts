import './setup';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Chapter, Novel } from 'src/models/novel';
import { createBookWithChapters } from 'src/services/agent-base/library/library';
import { importBookFromUrl } from 'src/services/agent-base/library/url-import';
import { ChapterContentService } from 'src/services/chapter-content-service';
import { titleOriginal } from 'src/services/localization/title-edit';
import { NovelScraperFactory, type NovelScraper } from 'src/services/scraper';
import { useBooksStore } from 'src/stores/books';
import { useSettingsStore } from 'src/stores/settings';

const CATALOG = 'https://ncode.syosetu.com/n1234ab/';
const OPTIONS = { targetLanguage: 'zh-CN', maxChapters: 20 } as const;

const scrapedChapter = (n: number): Chapter => ({
  id: `c${n}`,
  title: { original: `第${n}話`, translation: { id: `ct${n}`, translation: '', aiModelId: '' } },
  webUrl: `${CATALOG}${n}/`,
  createdAt: new Date(),
  lastEdited: new Date(),
});

const scrapedNovel = (chapterNumbers: number[], overrides: Partial<Novel> = {}): Novel => ({
  id: 'scraped',
  title: '站点上的书',
  author: '站点作者',
  description: '站点简介',
  webUrl: [CATALOG],
  volumes: [
    {
      id: 'v',
      title: { original: '正文', translation: { id: 'vt', translation: '', aiModelId: '' } },
      chapters: chapterNumbers.map(scrapedChapter),
    },
  ],
  createdAt: new Date(),
  lastEdited: new Date(),
  ...overrides,
});

type FetchNovel = NovelScraper['fetchNovel'];
type FetchChapterContent = NovelScraper['fetchChapterContent'];

/** 让爬虫工厂给出一个假的站点爬虫 */
function useScraper(
  options: {
    novel?: Novel;
    fetchNovel?: FetchNovel;
    fetchChapterContent?: FetchChapterContent;
  } = {},
) {
  const novel = options.novel ?? scrapedNovel([1, 2]);
  const scraper = {
    isValidUrl: (url: string) => url.startsWith('https://ncode.syosetu.com/'),
    catalogUrl: () => CATALOG,
    fetchNovel: vi.fn<FetchNovel>(
      options.fetchNovel ?? (() => Promise.resolve({ success: true, novel })),
    ),
    fetchChapterContent: vi.fn<FetchChapterContent>(
      options.fetchChapterContent ?? ((url) => Promise.resolve(`正文 ${url}\n第二段`)),
    ),
  };
  vi.spyOn(NovelScraperFactory, 'getScraper').mockReturnValue(scraper as unknown as NovelScraper);
  return scraper;
}

describe('基底 · 从网址导入书籍', () => {
  beforeEach(async () => {
    // 各个测试用同样的章节 ID：正文缓存不清掉的话，上一个测试的正文会被当成已有
    ChapterContentService.clearAllCache();
    await useSettingsStore().loadSettings();
    await useBooksStore().loadBooks();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('没有爬虫支持的网址：带回支持的站点，不写入书库', async () => {
    vi.spyOn(NovelScraperFactory, 'getScraper').mockReturnValue(null);
    const result = await importBookFromUrl('https://unknown.example/novel/1', OPTIONS);
    expect(result).toEqual({
      ok: false,
      reason: 'UNSUPPORTED_SITE',
      supportedSites: NovelScraperFactory.getSupportedSites(),
    });
    expect(useBooksStore().books).toEqual([]);
  });

  it('目录抓取失败：带回站点给出的原因', async () => {
    useScraper({ fetchNovel: () => Promise.resolve({ success: false, error: 'CORS blocked' }) });
    expect(await importBookFromUrl(CATALOG, OPTIONS)).toEqual({
      ok: false,
      reason: 'NOVEL_FETCH_FAILED',
      error: 'CORS blocked',
    });
    useScraper({ fetchNovel: () => Promise.resolve({ success: false }) });
    expect(await importBookFromUrl(CATALOG, OPTIONS)).toMatchObject({ error: 'Unknown error' });
  });

  it('新书：建书、抓取正文并落盘，带回抓到正文的章节', async () => {
    const scraper = useScraper();
    const result = await importBookFromUrl(CATALOG, { targetLanguage: 'en-US', maxChapters: 20 });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.isNewBook).toBe(true);
    expect(result.book.id).toBe('scraped');
    expect(result.book.targetLanguage).toBe('en-US');
    expect(result.addedCount).toBe(2);
    expect(result.savedCount).toBe(2);
    expect([...result.fetchedChapterIds].sort()).toEqual(['c1', 'c2']);
    expect(result.pendingCount).toBe(0);
    expect(result.failedChapters).toEqual([]);
    expect(result.ignoredChapters).toEqual([]);
    expect(result.volumes.flatMap((vol) => vol.chapters ?? []).map((ch) => ch.id)).toEqual([
      'c1',
      'c2',
    ]);
    expect(scraper.fetchChapterContent).toHaveBeenCalledTimes(2);
    const stored = await ChapterContentService.loadChapterContent('c1');
    expect(stored?.map((p) => p.text)).toEqual([`正文 ${CATALOG}1/`, '第二段']);
  });

  it('一次最多抓取 maxChapters 章，其余算待抓取；再次导入从没有正文的章节接着抓', async () => {
    const scraper = useScraper();
    const first = await importBookFromUrl(CATALOG, { targetLanguage: 'zh-CN', maxChapters: 1 });
    expect(first.ok && [...first.fetchedChapterIds]).toEqual(['c1']);
    expect(first.ok && first.pendingCount).toBe(1);

    scraper.fetchChapterContent.mockClear();
    const second = await importBookFromUrl(CATALOG, { targetLanguage: 'zh-CN', maxChapters: 1 });
    expect(second.ok).toBe(true);
    if (!second.ok) return;
    expect(second.isNewBook).toBe(false);
    expect(second.addedCount).toBe(0);
    expect([...second.fetchedChapterIds]).toEqual(['c2']);
    expect(second.pendingCount).toBe(0);
    expect(scraper.fetchChapterContent.mock.calls.map(([url]) => url)).toEqual([`${CATALOG}2/`]);
  });

  it('部分章节抓取失败：其余照常落盘，失败的列出并算待抓取', async () => {
    useScraper({
      fetchChapterContent: (url) =>
        url.endsWith('/2/') ? Promise.reject(new Error('503')) : Promise.resolve('正文'),
    });
    const result = await importBookFromUrl(CATALOG, OPTIONS);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.savedCount).toBe(1);
    expect(result.pendingCount).toBe(1);
    expect(result.failedChapters).toEqual([{ title: '第2話', url: `${CATALOG}2/`, error: '503' }]);
  });

  it('新书一章正文都没抓到：删掉刚建的空壳书，不留书 ID', async () => {
    useScraper({ fetchChapterContent: () => Promise.reject(new Error('blocked')) });
    const result = await importBookFromUrl(CATALOG, OPTIONS);
    expect(result).toMatchObject({
      ok: false,
      reason: 'CHAPTER_FETCH_FAILED',
      remainingBookId: null,
    });
    expect(result.ok === false && 'failedChapters' in result && result.failedChapters).toHaveLength(
      2,
    );
    expect(useBooksStore().books).toEqual([]);
  });

  it('书库里已有这本书（按来源网址认出）：只补新章节，保留用户改过的作者与简介', async () => {
    const created = await createBookWithChapters({
      title: '用户的书名',
      author: '用户的作者',
      targetLanguage: 'zh-CN',
      webUrl: `${CATALOG}#top`,
      volumeTitle: '正文',
      chapters: [{ title: '第1話', text: '已有的正文', webUrl: `${CATALOG}1/` }],
    });
    if (!created.ok) throw new Error(created.reason);
    const scraper = useScraper();

    const result = await importBookFromUrl(CATALOG, OPTIONS);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.isNewBook).toBe(false);
    expect(result.book.id).toBe(created.book.id);
    expect(result.book.title).toBe('用户的书名');
    expect(result.book.author).toBe('用户的作者');
    // 本地为空的简介用站点的补上
    expect(result.book.description).toBe('站点简介');
    expect(result.addedCount).toBe(1);
    expect([...result.fetchedChapterIds]).toEqual(['c2']);
    expect(scraper.fetchChapterContent.mock.calls.map(([url]) => url)).toEqual([`${CATALOG}2/`]);
    // 新章节进了同名的卷
    expect(result.volumes).toHaveLength(1);
    expect(result.volumes[0]!.chapters!.map((ch) => titleOriginal(ch.title))).toEqual([
      '第1話',
      '第2話',
    ]);
  });

  it('已有的书一章正文都没抓到：书留在书库，带回它的 ID', async () => {
    const created = await createBookWithChapters({
      title: '已有的书',
      targetLanguage: 'zh-CN',
      webUrl: CATALOG,
    });
    if (!created.ok) throw new Error(created.reason);
    useScraper({ fetchChapterContent: () => Promise.reject(new Error('blocked')) });
    expect(await importBookFromUrl(CATALOG, OPTIONS)).toMatchObject({
      ok: false,
      reason: 'CHAPTER_FETCH_FAILED',
      remainingBookId: created.book.id,
    });
    expect(useBooksStore().getBookById(created.book.id)).toBeDefined();
  });

  it('没有正文但网址不属于该站点的章节不去请求，列为忽略且不算待抓取', async () => {
    const created = await createBookWithChapters({
      title: '被动过手脚的书',
      targetLanguage: 'zh-CN',
      webUrl: CATALOG,
      chapters: [{ title: '内网', text: '', webUrl: 'http://127.0.0.1:8080/admin' }],
    });
    if (!created.ok) throw new Error(created.reason);
    const scraper = useScraper({ novel: scrapedNovel([1]) });
    const result = await importBookFromUrl(CATALOG, OPTIONS);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(scraper.fetchChapterContent.mock.calls.map(([url]) => url)).toEqual([`${CATALOG}1/`]);
    expect(result.ignoredChapters).toEqual([
      {
        chapterId: created.book.volumes![0]!.chapters![0]!.id,
        title: '内网',
        webUrl: 'http://127.0.0.1:8080/admin',
      },
    ]);
    expect(result.pendingCount).toBe(0);
  });

  it('同一目录网址的导入还在进行时，再次导入被拒绝；结束后可以再导入', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    useScraper({
      fetchNovel: async () => {
        await gate;
        return { success: true, novel: scrapedNovel([1]) };
      },
    });
    const running = importBookFromUrl(CATALOG, OPTIONS);
    expect(await importBookFromUrl(`${CATALOG}#top`, OPTIONS)).toEqual({
      ok: false,
      reason: 'IMPORT_IN_PROGRESS',
    });
    release();
    expect((await running).ok).toBe(true);
    expect((await importBookFromUrl(CATALOG, OPTIONS)).ok).toBe(true);
  });

  it('新书的正文一章都没写进去就出错：删掉空壳书', async () => {
    useScraper();
    vi.spyOn(ChapterContentService, 'saveChapterContent').mockRejectedValue(
      new Error('QuotaExceededError'),
    );
    expect(await importBookFromUrl(CATALOG, OPTIONS)).toEqual({
      ok: false,
      reason: 'IMPORT_FAILED',
      error: 'QuotaExceededError',
      remainingBookId: null,
    });
    expect(useBooksStore().books).toEqual([]);
  });

  it('新书已有章节写入、后面的写入出错：保留这本书并带回它的 ID', async () => {
    useScraper();
    const realSave = ChapterContentService.saveChapterContent.bind(ChapterContentService);
    let saves = 0;
    vi.spyOn(ChapterContentService, 'saveChapterContent').mockImplementation((...args) => {
      saves += 1;
      return saves === 1 ? realSave(...args) : Promise.reject(new Error('QuotaExceededError'));
    });
    expect(await importBookFromUrl(CATALOG, OPTIONS)).toEqual({
      ok: false,
      reason: 'IMPORT_FAILED',
      error: 'QuotaExceededError',
      remainingBookId: 'scraped',
    });
    expect(useBooksStore().getBookById('scraped')).toBeDefined();
  });

  it('导入途中书被删掉：报出书已不在', async () => {
    useScraper({
      fetchChapterContent: async () => {
        await useBooksStore().deleteBook('scraped');
        return '正文';
      },
      novel: scrapedNovel([1]),
    });
    expect(await importBookFromUrl(CATALOG, OPTIONS)).toEqual({
      ok: false,
      reason: 'BOOK_DELETED',
      bookId: 'scraped',
    });
  });
});
