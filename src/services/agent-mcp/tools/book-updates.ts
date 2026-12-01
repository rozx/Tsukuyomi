import type { BookSyncChangeset, SyncFailure } from 'src/models/book-sync';
import type { AppLocale } from 'src/models/locale';
import type { Novel } from 'src/models/novel';
import { BookSyncService } from 'src/services/book-sync/book-sync-service';
import { agentMcpError, type AgentMcpToolError, type AgentMcpToolSpec } from '../types';
import { useBooksStore } from 'src/stores/books';
import { summarizeBookProgress } from './chapter-progress';
import { describeChapters, resolveBookFromArgs } from './helpers';
import { refreshBookKeepingOpenChapter } from 'src/services/agent-base/book-access';

type BookSyncSession = Awaited<ReturnType<typeof BookSyncService.openSession>>;

const MISSING_SOURCE_HINT =
  'This book has no usable update source (no supported source URL or saved update recipe). Ask the user to set it up from the book update panel in the app, or add new chapters manually with add_chapters.';
const INVALID_SOURCE_HINT =
  'The saved update source can no longer be replayed. Ask the user to repair it from the book update panel in the app, or add new chapters manually with add_chapters.';

function errorCodeOf(error: unknown): string | undefined {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === 'string' && code ? code : undefined;
}

function errorMessageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function summarizeFailures(failures: readonly SyncFailure[]) {
  return failures.map((failure) => ({
    url: failure.url,
    code: failure.code,
    message: failure.message,
  }));
}

/** 打开会话并完成检查；来源缺失或失效时返回结构化错误而不是抛出 */
async function openAndCheck(
  bookId: string,
  deep: boolean,
): Promise<
  | { ok: true; session: BookSyncSession; changes: BookSyncChangeset }
  | { ok: false; error: AgentMcpToolError }
> {
  let session: BookSyncSession;
  try {
    session = await BookSyncService.openSession({ target: { bookId } });
  } catch (error) {
    const code = errorCodeOf(error);
    return {
      ok: false,
      error:
        code === 'RECIPE_MISSING'
          ? agentMcpError('UPDATE_SOURCE_MISSING', MISSING_SOURCE_HINT, { book_id: bookId })
          : agentMcpError(code ?? 'BOOK_UPDATE_FAILED', errorMessageOf(error), {
              book_id: bookId,
            }),
    };
  }

  try {
    const changes = deep ? await session.deepCheck() : await session.quickCheck();
    if (changes.status === 'invalid') {
      const failure = changes.failed[0];
      return {
        ok: false,
        error: agentMcpError(
          'UPDATE_SOURCE_INVALID',
          `${failure?.message ? `${failure.message} ` : ''}${INVALID_SOURCE_HINT}`,
          { book_id: bookId, ...(failure ? { reason_code: failure.code } : {}) },
        ),
      };
    }
    return { ok: true, session, changes };
  } catch (error) {
    return {
      ok: false,
      error: agentMcpError(errorCodeOf(error) ?? 'BOOK_UPDATE_FAILED', errorMessageOf(error), {
        book_id: bookId,
      }),
    };
  }
}

/**
 * 查不了来源站点（没有更新来源、来源失效、站点连不上）时，本地的翻译进度仍然有用：
 * 附在错误详情里，Agent 不会因为这本书没有更新来源就看不到还有没译的章节。
 */
async function withLocalProgress(
  error: AgentMcpToolError,
  book: Novel,
  language: AppLocale,
): Promise<AgentMcpToolError> {
  return {
    ...error,
    details: { ...error.details, local_progress: await summarizeBookProgress(book, language) },
  };
}

function readUrls(value: unknown): string[] | undefined {
  if (value === undefined || value === null) return undefined;
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is string => typeof item === 'string' && item.trim() !== '');
}

export const agentMcpBookUpdateTools: AgentMcpToolSpec[] = [
  {
    name: 'check_book_updates',
    description:
      'Check the source site of a book for updates. The quick check (default) lists chapters that are new on the site and counts imported chapters whose site date is newer; set deep to true to also compare the text of imported chapters and report which ones changed. Does not change chapter content. has_updates only covers the source site: local_progress reports the local translation state (chapter counts by status, first_untranslated_chapter, trailing_unfinished_count: how many chapters at the end of the book are not fully translated, and paragraph_count / translated_count / created_at of the latest two chapters with text), so chapters the user imported by hand but nobody translated yet are not missed when has_updates is false. When the site cannot be checked (no update source, a broken one, or a network failure), the error details still carry local_progress. This call always contacts the source site: to see only where translation stands locally, use list_books with include_progress (all recent books at once) or get_book instead.',
    category: 'library',
    permission: 'translate_and_edit',
    readOnlyHint: false,
    requiresBookStore: true,
    inputSchema: {
      type: 'object',
      properties: {
        book_id: {
          type: 'string',
          description: 'Book ID (optional if a book is currently open).',
        },
        deep: {
          type: 'boolean',
          description:
            'Also fetch and compare the text of already imported chapters (slower). Default false.',
        },
      },
    },
    execute: async (args, ctx) => {
      const resolved = resolveBookFromArgs(args, ctx);
      if (!resolved.ok) return resolved.error;
      const bookId = resolved.book.id;
      const deep = args.deep === true;

      const checked = await openAndCheck(bookId, deep);
      if (!checked.ok) {
        return withLocalProgress(checked.error, resolved.book, resolved.targetLanguage);
      }
      const { changes } = checked;
      // 用户可能刚手动导入过新章节：站点上没有新章节时，本地仍可能有没译的章节
      const localProgress = await summarizeBookProgress(
        useBooksStore().getBookById(bookId) ?? resolved.book,
        resolved.targetLanguage,
      );

      return {
        book_id: bookId,
        check: deep ? 'deep' : 'quick',
        has_updates:
          changes.new.length > 0 || changes.updated.length > 0 || changes.dateNewer.length > 0,
        new_chapters: changes.new.map((chapter) => ({ url: chapter.url, title: chapter.title })),
        updated_chapters: changes.updated.map((chapter) => ({
          chapter_id: chapter.chapterId,
          url: chapter.url,
          title: chapter.title,
          revised_paragraphs: chapter.revised,
          inserted_paragraphs: chapter.inserted,
          removed_paragraphs: chapter.removed,
          cleared_translation_versions: chapter.clearedVersions,
        })),
        // 站点日期较新但正文尚未比对的已导入章节；deep 检查后归零
        pending_compare_count: changes.dateNewer.length,
        skipped_count: changes.skipped.length,
        failed: summarizeFailures(changes.failed),
        local_progress: localProgress,
      };
    },
  },
  {
    name: 'apply_book_updates',
    description:
      'Import updates from the source site into a book. By default only chapters that are new on the site are imported. Set include_updated to true to also apply text changes to already imported chapters — revised paragraphs lose their existing translations, so confirm with the user first. Use urls to limit the import to specific chapters reported by check_book_updates. status "up_to_date" means there was nothing to import; "partial" means some chapters could not be checked or imported and are listed in failed. skipped_updated_count counts already imported chapters whose date on the site is newer but whose text was not compared (their text is only compared with include_updated). The result lists the imported chapters in applied_chapters (chapter_id, volume_id, title_original, url), so there is no need to call get_book afterwards to find them.',
    category: 'library',
    permission: 'translate_and_edit',
    readOnlyHint: false,
    requiresBookStore: true,
    serializeWritesPerBook: true,
    inputSchema: {
      type: 'object',
      properties: {
        book_id: {
          type: 'string',
          description: 'Book ID (optional if a book is currently open).',
        },
        urls: {
          type: 'array',
          items: { type: 'string' },
          description:
            'Chapter URLs to import, taken from check_book_updates. Omit to import every new chapter.',
        },
        include_updated: {
          type: 'boolean',
          description:
            'Also compare and apply text changes to already imported chapters. Default false.',
        },
      },
    },
    execute: async (args, ctx) => {
      const resolved = resolveBookFromArgs(args, ctx);
      if (!resolved.ok) return resolved.error;
      const bookId = resolved.book.id;
      const includeUpdated = args.include_updated === true;

      const checked = await openAndCheck(bookId, includeUpdated);
      if (!checked.ok) return checked.error;
      const { session, changes } = checked;

      const available = [
        ...changes.new.map((chapter) => chapter.url),
        ...(includeUpdated ? changes.updated.map((chapter) => chapter.url) : []),
      ];
      const requested = readUrls(args.urls);
      let urls = available;
      if (requested !== undefined) {
        const allowed = new Set(available);
        const unknown = requested.filter((url) => !allowed.has(url));
        if (requested.length === 0 || unknown.length > 0) {
          return agentMcpError(
            'INVALID_ARGS',
            'urls must be a non-empty list of chapter URLs reported by check_book_updates (set include_updated to true to apply changed chapters).',
            { book_id: bookId, unknown_urls: unknown },
          );
        }
        urls = available.filter((url) => requested.includes(url));
      }

      // 按日期看已变化、但正文没有比对的已导入章节数，提示 Agent 还有内容没跟上。
      // 比对正文时抓取失败或额度用尽的章节也留在这里，所以 include_updated 时不能直接当作 0
      const skippedUpdatedCount = changes.dateNewer.length;
      // 检查阶段没能比对的章节：不带回去的话，Agent 会把没检查完当成已经更新
      const checkFailures = summarizeFailures(changes.failed);

      if (urls.length === 0) {
        return {
          book_id: bookId,
          status: checkFailures.length > 0 ? 'partial' : 'up_to_date',
          applied_count: 0,
          applied_urls: [],
          applied_chapters: [],
          skipped_updated_count: skippedUpdatedCount,
          failed: checkFailures,
        };
      }

      try {
        const result = await session.apply({ urls });
        // 直接带回导入章节的 ID：长篇的整本目录很大，不应该为了拿新章节的 ID 再读一遍
        const applied = new Set(result.appliedUrls);
        const fresh = applied.size > 0 ? await refreshBookKeepingOpenChapter(bookId) : undefined;
        return {
          book_id: bookId,
          status:
            result.status === 'success' && checkFailures.length > 0 ? 'partial' : result.status,
          applied_count: result.appliedUrls.length,
          applied_urls: result.appliedUrls,
          applied_chapters: fresh
            ? describeChapters(fresh, (chapter) =>
                Boolean(chapter.webUrl && applied.has(chapter.webUrl)),
              )
            : [],
          skipped_updated_count: skippedUpdatedCount,
          failed: [...checkFailures, ...summarizeFailures(result.failed)],
        };
      } catch (error) {
        return agentMcpError(errorCodeOf(error) ?? 'BOOK_UPDATE_FAILED', errorMessageOf(error), {
          book_id: bookId,
        });
      }
    },
  },
];
