import type {
  BookSyncApplyResult,
  BookSyncChangeset,
  SyncFailure,
  SyncNewChapter,
  SyncUpdatedChapter,
} from 'src/models/book-sync';
import type { AppLocale } from 'src/models/locale';
import type { Novel } from 'src/models/novel';
import { BookSyncService } from 'src/services/book-sync/book-sync-service';
import { listBookChapters } from 'src/utils/book-chapters';
import { getLibraryBook, refreshBookKeepingOpenChapter } from './book-access';
import { collectBookProgress, type BookProgress } from '../chapters/chapter-progress';

/**
 * 基底 · 连载更新：到书的来源站点检查有没有新章节、已导入的章节有没有改动，
 * 以及把这些更新导入书里。来源缺失、失效或途中出错时带回原因，不抛出。
 */

type BookSyncSession = Awaited<ReturnType<typeof BookSyncService.openSession>>;

export type BookUpdateFailure =
  /** 这本书没有可用的更新来源 */
  | { ok: false; reason: 'SOURCE_MISSING' }
  /** 保存的更新来源已经不能用；failure 是站点检查给出的原因 */
  | { ok: false; reason: 'SOURCE_INVALID'; failure: SyncFailure | undefined }
  /** 打开来源、检查或导入时出错；code 是错误自带的代码（没有时为 undefined） */
  | { ok: false; reason: 'FAILED'; code: string | undefined; message: string };

function failureOf(error: unknown): BookUpdateFailure {
  const code = (error as { code?: unknown } | null)?.code;
  return {
    ok: false,
    reason: 'FAILED',
    code: typeof code === 'string' && code ? code : undefined,
    message: error instanceof Error ? error.message : String(error),
  };
}

/** 打开会话并完成检查；来源缺失或失效时返回原因而不是抛出 */
async function openAndCheck(
  bookId: string,
  deep: boolean,
): Promise<{ ok: true; session: BookSyncSession; changes: BookSyncChangeset } | BookUpdateFailure> {
  let session: BookSyncSession;
  try {
    session = await BookSyncService.openSession({ target: { bookId } });
  } catch (error) {
    const failure = failureOf(error);
    return failure.reason === 'FAILED' && failure.code === 'RECIPE_MISSING'
      ? { ok: false, reason: 'SOURCE_MISSING' }
      : failure;
  }

  try {
    const changes = deep ? await session.deepCheck() : await session.quickCheck();
    if (changes.status === 'invalid') {
      return { ok: false, reason: 'SOURCE_INVALID', failure: changes.failed[0] };
    }
    return { ok: true, session, changes };
  } catch (error) {
    return failureOf(error);
  }
}

export interface BookUpdateCheck {
  ok: true;
  /** 来源站点上有新章节、有改动的章节，或有日期较新但还没比对的章节 */
  hasUpdates: boolean;
  newChapters: SyncNewChapter[];
  /** 正文有改动的已导入章节（深度检查才会比对出来） */
  updatedChapters: SyncUpdatedChapter[];
  /** 站点日期较新但正文尚未比对的已导入章节数；深度检查后归零 */
  pendingCompareCount: number;
  skippedCount: number;
  failed: SyncFailure[];
}

/** 本地的翻译进度：站点查不了时也给出 */
interface WithLocalProgress {
  localProgress: BookProgress;
}

/**
 * 检查来源站点的更新，不改动章节内容。快速检查只看目录与日期，deep 时还比对已导入章节的正文。
 * 结果只说明来源站点的情况，所以总是附上本地的翻译进度：站点上没有新章节时，本地仍可能有
 * 手动导入后还没译的章节；站点查不了（没有来源、来源失效、连不上）时也照样给出。
 * @param options.latestCount 本地进度里带上最新几章
 */
export async function checkBookUpdates(
  book: Novel,
  language: AppLocale,
  options: { deep: boolean; latestCount: number },
): Promise<(BookUpdateCheck | BookUpdateFailure) & WithLocalProgress> {
  const progressOptions = { latestCount: options.latestCount };
  const checked = await openAndCheck(book.id, options.deep);
  if (!checked.ok) {
    return {
      ...checked,
      localProgress: await collectBookProgress(book, language, progressOptions),
    };
  }
  const { changes } = checked;
  // 用户可能刚手动导入过新章节：按书库里最新的这本书统计
  const localProgress = await collectBookProgress(
    getLibraryBook(book.id) ?? book,
    language,
    progressOptions,
  );
  return {
    ok: true,
    hasUpdates:
      changes.new.length > 0 || changes.updated.length > 0 || changes.dateNewer.length > 0,
    newChapters: changes.new,
    updatedChapters: changes.updated,
    pendingCompareCount: changes.dateNewer.length,
    skippedCount: changes.skipped.length,
    failed: changes.failed,
    localProgress,
  };
}

export interface BookUpdateApplied {
  ok: true;
  /**
   * up_to_date：没有可导入的章节；partial：有章节没能检查或导入；
   * success / failed：导入的结果
   */
  status: 'up_to_date' | BookSyncApplyResult['status'];
  appliedUrls: string[];
  /** 导入之后书库里的这本书；什么都没导入时为 undefined */
  book: Novel | undefined;
  /** 导入进来的章节（按来源网址认出） */
  appliedChapterIds: ReadonlySet<string>;
  /**
   * 按日期看已变化、但正文没有比对的已导入章节数。
   * 比对正文时抓取失败或额度用尽的章节也留在这里，所以 includeUpdated 时不一定是 0
   */
  skippedUpdatedCount: number;
  /** 检查阶段没能比对的章节与导入失败的章节 */
  failed: SyncFailure[];
}

/**
 * 把来源站点的更新导入书里。默认只导入站点上的新章节；includeUpdated 时还比对已导入章节的
 * 正文并应用改动（被改动的段落会失去已有译文）。
 * @param options.urls 只导入这些章节；必须出自这次检查到的可导入章节，否则不导入并报出不认识的网址
 */
export async function applyBookUpdates(
  bookId: string,
  options: { includeUpdated: boolean; urls?: readonly string[] | undefined },
): Promise<
  | BookUpdateApplied
  | BookUpdateFailure
  | { ok: false; reason: 'UNKNOWN_URLS'; unknownUrls: string[] }
> {
  const checked = await openAndCheck(bookId, options.includeUpdated);
  if (!checked.ok) return checked;
  const { session, changes } = checked;

  const available = [
    ...changes.new.map((chapter) => chapter.url),
    ...(options.includeUpdated ? changes.updated.map((chapter) => chapter.url) : []),
  ];
  const requested = options.urls;
  let urls = available;
  if (requested !== undefined) {
    const allowed = new Set(available);
    const unknownUrls = requested.filter((url) => !allowed.has(url));
    if (requested.length === 0 || unknownUrls.length > 0) {
      return { ok: false, reason: 'UNKNOWN_URLS', unknownUrls };
    }
    urls = available.filter((url) => requested.includes(url));
  }

  const skippedUpdatedCount = changes.dateNewer.length;
  // 检查阶段没能比对的章节：不带回去的话，调用方会把没检查完当成已经更新
  const checkFailures = changes.failed;

  if (urls.length === 0) {
    return {
      ok: true,
      status: checkFailures.length > 0 ? 'partial' : 'up_to_date',
      appliedUrls: [],
      book: undefined,
      appliedChapterIds: new Set(),
      skippedUpdatedCount,
      failed: checkFailures,
    };
  }

  try {
    const result = await session.apply({ urls });
    const applied = new Set(result.appliedUrls);
    const book = applied.size > 0 ? await refreshBookKeepingOpenChapter(bookId) : undefined;
    const appliedChapterIds = new Set(
      listBookChapters(book)
        .filter((chapter) => Boolean(chapter.webUrl && applied.has(chapter.webUrl)))
        .map((chapter) => chapter.id),
    );
    return {
      ok: true,
      status: result.status === 'success' && checkFailures.length > 0 ? 'partial' : result.status,
      appliedUrls: result.appliedUrls,
      book,
      appliedChapterIds,
      skippedUpdatedCount,
      failed: [...checkFailures, ...result.failed],
    };
  } catch (error) {
    return failureOf(error);
  }
}
