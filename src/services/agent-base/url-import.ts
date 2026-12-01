import { v4 } from 'uuid';
import type { AppLocale } from 'src/models/locale';
import type { Novel, Paragraph, Volume } from 'src/models/novel';
import { ChapterContentService } from 'src/services/chapter-content-service';
import { titleOriginal } from 'src/services/localization/title-edit';
import { NovelScraperFactory, type NovelScraper } from 'src/services/scraper';
import { pickScraperConcurrency } from 'src/services/settings/settings-parsers';
import { useBooksStore } from 'src/stores/books';
import { useSettingsStore } from 'src/stores/settings';
import { mapConcurrent } from 'src/utils/map-concurrent';
import { loadChapterParagraphs, refreshBookKeepingOpenChapter } from './book-access';
import { countChaptersInVolumes } from './book-info';
import { createEmptyVolume, textToParagraphs } from './library';

/**
 * 基底 · 从网址导入书籍：用站点爬虫抓目录，建书或并入书库里已有的同一本书，
 * 再分批抓取还没有正文的章节并落盘。同一目录网址同时只进行一次导入。
 */

/** 同一规范化目录 URL 的在途导入锁，阻止重叠调用互相覆盖或重复抓取 */
const inFlightUrlImports = new Set<string>();

export interface FailedChapterFetch {
  title: string;
  url: string;
  error: string;
}

export interface ChapterFetchTarget {
  chapterId: string;
  title: string;
  webUrl: string;
}

interface FetchBatchResult {
  attemptedCount: number;
  fetchedByChapterId: Map<string, Paragraph[]>;
  pendingCount: number;
  failedChapters: FailedChapterFetch[];
}

function normalizeComparableUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (!trimmed) return '';
  try {
    const parsed = new URL(trimmed);
    parsed.hash = '';
    const pathname = parsed.pathname.replace(/\/+$/, '');
    return `${parsed.protocol}//${parsed.host.toLowerCase()}${pathname}${parsed.search}`;
  } catch {
    return trimmed.replace(/\/+$/, '');
  }
}

function findExistingBookByUrls(
  books: readonly Novel[],
  candidates: readonly string[],
): Novel | undefined {
  const normalizedCandidates = new Set(candidates.map(normalizeComparableUrl).filter(Boolean));
  if (normalizedCandidates.size === 0) return undefined;
  return books.find((book) =>
    (book.webUrl ?? []).some((u) => normalizedCandidates.has(normalizeComparableUrl(u))),
  );
}

async function fetchChapterTargets(
  targets: readonly ChapterFetchTarget[],
  scraper: NovelScraper,
  maxChapters: number,
): Promise<FetchBatchResult> {
  const selected = targets.slice(0, maxChapters);
  const skippedCount = targets.length - selected.length;
  const failedChapters: FailedChapterFetch[] = [];
  const fetchedByChapterId = new Map<string, Paragraph[]>();
  const concurrency = pickScraperConcurrency(useSettingsStore().settings.scraperConcurrencyLimit);

  await mapConcurrent(selected, concurrency, async (target) => {
    try {
      const text = await scraper.fetchChapterContent(target.webUrl);
      fetchedByChapterId.set(target.chapterId, textToParagraphs(text));
    } catch (error) {
      failedChapters.push({
        title: target.title,
        url: target.webUrl,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  });

  return {
    attemptedCount: selected.length,
    fetchedByChapterId,
    pendingCount: skippedCount + failedChapters.length,
    failedChapters,
  };
}

/**
 * 找出还没有正文、需要抓取的章节。
 * 只抓取属于本站点的网址：章节上的网址可以由外部工具写入（create_book / add_chapters 的 web_url），
 * 不加限制的话，导入时会去请求任意地址（包括本机与内网），桌面版的抓取还不受浏览器跨域限制。
 * 不属于本站点的章节放进 ignored，如实报告但不请求。
 */
async function collectEmptyChapterTargets(
  volumes: readonly Volume[],
  scraper: NovelScraper,
): Promise<{ targets: ChapterFetchTarget[]; ignored: ChapterFetchTarget[] }> {
  const targets: ChapterFetchTarget[] = [];
  const ignored: ChapterFetchTarget[] = [];
  for (const vol of volumes) {
    for (const ch of vol.chapters ?? []) {
      if (!ch.webUrl) continue;
      if (ch.content && ch.content.length > 0) continue;
      const stored = await loadChapterParagraphs(ch);
      if (stored.length === 0) {
        const target = { chapterId: ch.id, title: titleOriginal(ch.title), webUrl: ch.webUrl };
        (scraper.isValidUrl(ch.webUrl) ? targets : ignored).push(target);
      }
    }
  }
  return { targets, ignored };
}

function collectBookChapterIds(book: Novel): Set<string> {
  const ids = new Set<string>();
  for (const vol of book.volumes ?? []) {
    for (const ch of vol.chapters ?? []) {
      ids.add(ch.id);
    }
  }
  return ids;
}

/**
 * @param onChapterSaved 每写入一章就调用一次：后面的写入失败时，调用方据此知道已经有正文落盘，
 *   不能把这本书当作空壳回滚删除
 */
async function persistFetchedChapterContents(
  bookId: string,
  fetchedByChapterId: ReadonlyMap<string, Paragraph[]>,
  onChapterSaved: () => void,
): Promise<{ savedCount: number; bookDeleted: boolean }> {
  const booksStore = useBooksStore();
  const initialLiveBook = booksStore.getBookById(bookId);
  if (!initialLiveBook) {
    return { savedCount: 0, bookDeleted: true };
  }

  let savedCount = 0;
  for (const [chapterId, paragraphs] of fetchedByChapterId) {
    // 写入前确认目标书籍与章节仍然存在，防止导入中途删书/删章后写出孤儿记录
    const liveBook = booksStore.getBookById(bookId);
    if (!liveBook) {
      return { savedCount, bookDeleted: true };
    }
    if (!collectBookChapterIds(liveBook).has(chapterId)) continue;

    // 写入前再确认一次：若并发操作已写入该章正文/译文，绝不覆盖
    const existingContent = await ChapterContentService.loadChapterContent(chapterId);
    if (existingContent && existingContent.length > 0) continue;

    await ChapterContentService.saveChapterContent(chapterId, paragraphs, { bookId });
    savedCount += 1;
    onChapterSaved();
  }

  if (savedCount > 0 && booksStore.getBookById(bookId)) {
    // 用户正打开这本书的某一章时保持该章正文已加载，补齐的正文才能立刻显示在阅读区
    await refreshBookKeepingOpenChapter(bookId);
  }
  return { savedCount, bookDeleted: !booksStore.getBookById(bookId) };
}

function indexExistingChaptersByUrl(volumes: readonly Volume[]): Set<string> {
  const index = new Set<string>();
  for (const vol of volumes) {
    for (const ch of vol.chapters ?? []) {
      const urlKey = ch.webUrl ? normalizeComparableUrl(ch.webUrl) : '';
      if (urlKey) index.add(urlKey);
    }
  }
  return index;
}

function findOrCreateVolumeByTitle(volumes: Volume[], title: string): Volume {
  const existing = volumes.find((v) => titleOriginal(v.title) === title);
  if (existing) return existing;
  const created = createEmptyVolume(title);
  volumes.push(created);
  return created;
}

function mergeUniqueUrls(
  baseUrls: readonly string[] | undefined,
  extraUrls: readonly string[],
): string[] {
  const merged = [...(baseUrls ?? [])];
  const seen = new Set(merged.map(normalizeComparableUrl));
  for (const candidate of extraUrls) {
    const key = normalizeComparableUrl(candidate);
    if (key && !seen.has(key)) {
      seen.add(key);
      merged.push(candidate);
    }
  }
  return merged;
}

function mergeCatalogIntoExistingVolumes(
  existing: Novel,
  fetched: Novel,
): { volumes: Volume[]; addedCount: number } {
  const volumes: Volume[] = (existing.volumes ?? []).map((v) => ({
    ...v,
    chapters: [...(v.chapters ?? [])],
  }));
  const existingChapterUrls = indexExistingChaptersByUrl(volumes);
  let addedCount = 0;

  for (const fetchedVol of fetched.volumes ?? []) {
    const volTitle = titleOriginal(fetchedVol.title);
    for (const fetchedCh of fetchedVol.chapters ?? []) {
      const urlKey = fetchedCh.webUrl ? normalizeComparableUrl(fetchedCh.webUrl) : '';
      if (urlKey && existingChapterUrls.has(urlKey)) continue;

      const targetVol = findOrCreateVolumeByTitle(volumes, volTitle);
      targetVol.chapters = [...(targetVol.chapters ?? []), { ...fetchedCh }];
      addedCount += 1;
      if (urlKey) existingChapterUrls.add(urlKey);
    }
  }

  return { volumes, addedCount };
}

async function prepareBookForUrlImport(
  fetchedNovel: Novel,
  url: string,
  catalogUrl: string,
  targetLanguage: AppLocale,
  /** 书库里已经有这本书时立刻调用：之后的写入即使失败，调用方也知道该续用哪本书 */
  onExistingBook: (bookId: string) => void,
): Promise<{
  bookId: string;
  isNewBook: boolean;
  addedCount: number;
  volumes: Volume[];
}> {
  const booksStore = useBooksStore();
  const existing = findExistingBookByUrls(booksStore.books, [
    url,
    catalogUrl,
    ...(fetchedNovel.webUrl ?? []),
  ]);

  if (existing) {
    onExistingBook(existing.id);
    const { volumes, addedCount } = mergeCatalogIntoExistingVolumes(existing, fetchedNovel);
    const mergedUrls = mergeUniqueUrls(existing.webUrl, [
      catalogUrl,
      ...(fetchedNovel.webUrl ?? []),
    ]);
    // 保留用户已编辑的书名、作者与简介，仅在本地为空时回填站点元数据
    await booksStore.updateBook(existing.id, {
      author: existing.author || fetchedNovel.author,
      description: existing.description || fetchedNovel.description,
      webUrl: mergedUrls,
      volumes,
      lastEdited: new Date(),
    });
    return { bookId: existing.id, isNewBook: false, addedCount, volumes };
  }

  const now = new Date();
  const volumes: Volume[] = (fetchedNovel.volumes ?? []).map((v) => ({
    ...v,
    chapters: (v.chapters ?? []).map((ch) => ({ ...ch })),
  }));
  const initialBook: Novel = {
    ...fetchedNovel,
    id: fetchedNovel.id || v4(),
    webUrl: mergeUniqueUrls(fetchedNovel.webUrl, [catalogUrl]),
    targetLanguage: fetchedNovel.targetLanguage ?? targetLanguage,
    volumes,
    createdAt: fetchedNovel.createdAt ?? now,
    lastEdited: now,
  };
  await booksStore.addBook(initialBook);
  return {
    bookId: initialBook.id,
    isNewBook: true,
    addedCount: countChaptersInVolumes(volumes),
    volumes,
  };
}

export interface UrlImportOptions {
  /** 新建的书用的目标语言（站点给出语言时以站点为准；已有的书不改） */
  targetLanguage: AppLocale;
  /** 这一次最多抓取多少章正文 */
  maxChapters: number;
}

export type UrlImportResult =
  /** 没有爬虫支持这个网址 */
  | { ok: false; reason: 'UNSUPPORTED_SITE'; supportedSites: string[] }
  /** 同一目录网址的导入还在进行 */
  | { ok: false; reason: 'IMPORT_IN_PROGRESS' }
  /** 目录没抓到；书库没有改动 */
  | { ok: false; reason: 'NOVEL_FETCH_FAILED'; error: string }
  /** 试着抓了正文但一章都没抓到；remainingBookId 是仍留在书库里的这本书（没有时为 null） */
  | {
      ok: false;
      reason: 'CHAPTER_FETCH_FAILED';
      failedChapters: FailedChapterFetch[];
      remainingBookId: string | null;
    }
  /** 写入正文时这本书已经被删掉 */
  | { ok: false; reason: 'BOOK_DELETED'; bookId: string }
  /** 途中出错；remainingBookId 同上 */
  | { ok: false; reason: 'IMPORT_FAILED'; error: string; remainingBookId: string | null }
  | {
      ok: true;
      /** 导入之后书库里的这本书 */
      book: Novel;
      volumes: Volume[];
      /** 这次新建了书（否则是并入书库里已有的书） */
      isNewBook: boolean;
      /** 目录里新加进来的章节数 */
      addedCount: number;
      /** 这次写入正文的章节数 */
      savedCount: number;
      /** 这次抓到正文的章节 */
      fetchedChapterIds: ReadonlySet<string>;
      /** 还没有正文、等下次再抓的章节数（含这次抓取失败的） */
      pendingCount: number;
      failedChapters: FailedChapterFetch[];
      /** 没有正文、但网址不属于该站点的章节：不会去请求，也不计入待抓取 */
      ignoredChapters: ChapterFetchTarget[];
    };

/**
 * 从支持的站点网址导入一本书：书库里已有（按来源网址认出）就并入新章节，否则新建；
 * 然后抓取还没有正文的章节，一次最多 maxChapters 章，剩下的再次调用时接着抓。
 * 新建的书如果一章正文都没有写进去，会被删掉，避免留下空壳。
 */
export async function importBookFromUrl(
  url: string,
  options: UrlImportOptions,
): Promise<UrlImportResult> {
  const scraper = NovelScraperFactory.getScraper(url);
  if (!scraper) {
    return {
      ok: false,
      reason: 'UNSUPPORTED_SITE',
      supportedSites: NovelScraperFactory.getSupportedSites(),
    };
  }

  const catalogUrl = scraper.catalogUrl(url);
  const lockKey = normalizeComparableUrl(catalogUrl) || normalizeComparableUrl(url);
  if (inFlightUrlImports.has(lockKey)) return { ok: false, reason: 'IMPORT_IN_PROGRESS' };

  const booksStore = useBooksStore();
  let createdNewBookId: string | null = null;
  let preparedBookId: string | null = null;
  let savedAnyChapter = false;
  /** 失败返回前调用：书仍在书库则返回其 ID */
  const remainingBookId = (): string | null =>
    preparedBookId && booksStore.getBookById(preparedBookId) ? preparedBookId : null;

  inFlightUrlImports.add(lockKey);
  try {
    const fetched = await scraper.fetchNovel(url);
    if (!fetched.success || !fetched.novel) {
      return { ok: false, reason: 'NOVEL_FETCH_FAILED', error: fetched.error ?? 'Unknown error' };
    }

    const prepared = await prepareBookForUrlImport(
      fetched.novel,
      url,
      catalogUrl,
      options.targetLanguage,
      (bookId) => {
        preparedBookId = bookId;
      },
    );
    preparedBookId = prepared.bookId;
    if (prepared.isNewBook) {
      createdNewBookId = prepared.bookId;
    }

    const { targets, ignored } = await collectEmptyChapterTargets(prepared.volumes, scraper);
    const batch = await fetchChapterTargets(targets, scraper, options.maxChapters);

    if (batch.attemptedCount > 0 && batch.fetchedByChapterId.size === 0) {
      if (createdNewBookId && booksStore.getBookById(createdNewBookId)) {
        await booksStore.deleteBook(createdNewBookId);
        createdNewBookId = null;
      }
      return {
        ok: false,
        reason: 'CHAPTER_FETCH_FAILED',
        failedChapters: batch.failedChapters,
        remainingBookId: remainingBookId(),
      };
    }

    const { savedCount, bookDeleted } = await persistFetchedChapterContents(
      prepared.bookId,
      batch.fetchedByChapterId,
      () => {
        savedAnyChapter = true;
      },
    );
    if (bookDeleted) return { ok: false, reason: 'BOOK_DELETED', bookId: prepared.bookId };

    const latestBook = booksStore.getBookById(prepared.bookId)!;
    return {
      ok: true,
      book: latestBook,
      volumes: latestBook.volumes ?? prepared.volumes,
      isNewBook: prepared.isNewBook,
      addedCount: prepared.addedCount,
      savedCount,
      fetchedChapterIds: new Set(batch.fetchedByChapterId.keys()),
      pendingCount: batch.pendingCount,
      failedChapters: batch.failedChapters,
      ignoredChapters: ignored,
    };
  } catch (error) {
    // 新建目录壳后若在落盘阶段意外抛错且尚无任何章节成功写入，则回滚删除空壳书避免产生重复书
    if (createdNewBookId && !savedAnyChapter && booksStore.getBookById(createdNewBookId)) {
      try {
        await booksStore.deleteBook(createdNewBookId);
      } catch {
        // 回滚失败不影响返回原始导入错误
      }
    }
    return {
      ok: false,
      reason: 'IMPORT_FAILED',
      error: error instanceof Error ? error.message : String(error),
      remainingBookId: remainingBookId(),
    };
  } finally {
    inFlightUrlImports.delete(lockKey);
  }
}
