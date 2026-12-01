import type { SyncFailure } from 'src/models/book-sync';
import {
  applyBookUpdates,
  checkBookUpdates,
  type BookUpdateFailure,
} from 'src/services/agent-base/book-updates';
import { agentMcpError, type AgentMcpToolError, type AgentMcpToolSpec } from '../types';
import { formatBookProgress, LATEST_CHAPTER_COUNT } from './chapter-progress';
import { describeChapters, resolveBookFromArgs } from './helpers';

/**
 * check_book_updates / apply_book_updates：到来源站点检查与导入更新都在基底
 *（agent-base/book-updates），这里只解析参数、把结果与失败原因写成响应。
 */

const MISSING_SOURCE_HINT =
  'This book has no usable update source (no supported source URL or saved update recipe). Ask the user to set it up from the book update panel in the app, or add new chapters manually with add_chapters.';
const INVALID_SOURCE_HINT =
  'The saved update source can no longer be replayed. Ask the user to repair it from the book update panel in the app, or add new chapters manually with add_chapters.';

function summarizeFailures(failures: readonly SyncFailure[]) {
  return failures.map((failure) => ({
    url: failure.url,
    code: failure.code,
    message: failure.message,
  }));
}

/** 来源缺失、失效或途中出错时的错误 */
function bookUpdateError(failure: BookUpdateFailure, bookId: string): AgentMcpToolError {
  switch (failure.reason) {
    case 'SOURCE_MISSING':
      return agentMcpError('UPDATE_SOURCE_MISSING', MISSING_SOURCE_HINT, { book_id: bookId });
    case 'SOURCE_INVALID': {
      const reason = failure.failure;
      return agentMcpError(
        'UPDATE_SOURCE_INVALID',
        `${reason?.message ? `${reason.message} ` : ''}${INVALID_SOURCE_HINT}`,
        { book_id: bookId, ...(reason ? { reason_code: reason.code } : {}) },
      );
    }
    case 'FAILED':
      return agentMcpError(failure.code ?? 'BOOK_UPDATE_FAILED', failure.message, {
        book_id: bookId,
      });
  }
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

      const checked = await checkBookUpdates(resolved.book, resolved.targetLanguage, {
        deep,
        latestCount: LATEST_CHAPTER_COUNT,
      });
      const localProgress = formatBookProgress(checked.localProgress);
      if (!checked.ok) {
        // 查不了来源站点（没有更新来源、来源失效、站点连不上）时，本地的翻译进度仍然有用：
        // 附在错误详情里，Agent 不会因为这本书没有更新来源就看不到还有没译的章节
        const error = bookUpdateError(checked, bookId);
        return { ...error, details: { ...error.details, local_progress: localProgress } };
      }

      return {
        book_id: bookId,
        check: deep ? 'deep' : 'quick',
        has_updates: checked.hasUpdates,
        new_chapters: checked.newChapters.map((chapter) => ({
          url: chapter.url,
          title: chapter.title,
        })),
        updated_chapters: checked.updatedChapters.map((chapter) => ({
          chapter_id: chapter.chapterId,
          url: chapter.url,
          title: chapter.title,
          revised_paragraphs: chapter.revised,
          inserted_paragraphs: chapter.inserted,
          removed_paragraphs: chapter.removed,
          cleared_translation_versions: chapter.clearedVersions,
        })),
        // 站点日期较新但正文尚未比对的已导入章节；deep 检查后归零
        pending_compare_count: checked.pendingCompareCount,
        skipped_count: checked.skippedCount,
        failed: summarizeFailures(checked.failed),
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

      const result = await applyBookUpdates(bookId, {
        includeUpdated: args.include_updated === true,
        urls: readUrls(args.urls),
      });
      if (!result.ok) {
        if (result.reason !== 'UNKNOWN_URLS') return bookUpdateError(result, bookId);
        return agentMcpError(
          'INVALID_ARGS',
          'urls must be a non-empty list of chapter URLs reported by check_book_updates (set include_updated to true to apply changed chapters).',
          { book_id: bookId, unknown_urls: result.unknownUrls },
        );
      }

      const { book } = result;
      return {
        book_id: bookId,
        status: result.status,
        applied_count: result.appliedUrls.length,
        applied_urls: result.appliedUrls,
        // 直接带回导入章节的 ID：长篇的整本目录很大，不应该为了拿新章节的 ID 再读一遍
        applied_chapters: book
          ? describeChapters(book, (chapter) => result.appliedChapterIds.has(chapter.id))
          : [],
        skipped_updated_count: result.skippedUpdatedCount,
        failed: summarizeFailures(result.failed),
      };
    },
  },
];
