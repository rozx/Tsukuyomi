import type { AppLocale } from 'src/models/locale';
import { isAppLocale } from 'src/models/locale';
import { countChaptersInVolumes } from 'src/services/agent-base/book-info';
import { readTrimmedString } from 'src/services/agent-base/tool-args';
import { importBookFromUrl, type FailedChapterFetch } from 'src/services/agent-base/url-import';
import { agentMcpError, type AgentMcpToolSpec } from '../types';
import { describeChapters } from './helpers';

/**
 * import_book_from_url：抓目录、建书或并入已有的书、分批抓正文都在基底
 *（agent-base/url-import），这里只解析参数、把结果与失败原因写成响应。
 */

const DEFAULT_IMPORT_MAX_CHAPTERS = 20;
const MAX_IMPORT_CHAPTERS_PER_CALL = 50;
const URL_IMPORT_FALLBACK_HINT =
  'Fetch the novel content yourself and call create_book followed by add_chapters to import it directly.';
const URL_IMPORT_FALLBACK_TOOLS = ['create_book', 'add_chapters'] as const;
const EXISTING_BOOK_FALLBACK_TOOLS = ['add_chapters'] as const;

/**
 * 书仍留在书库时（已有书或已落盘部分章节）必须带回 book_id 并只建议 add_chapters，
 * 否则 Agent 按提示重新 create_book 会产生重复书。
 */
function buildUrlImportFailedError(
  url: string,
  message: string,
  extraDetails?: Record<string, unknown>,
  remainingBookId?: string | null,
) {
  if (remainingBookId) {
    return agentMcpError(
      'URL_IMPORT_FAILED',
      `${message} The book already exists in the library (book_id: ${remainingBookId}). Retry later, or fetch the missing chapter content yourself and call add_chapters with this book_id. Do not create the book again.`,
      {
        url,
        ...extraDetails,
        book_id: remainingBookId,
        fallback_tools: [...EXISTING_BOOK_FALLBACK_TOOLS],
      },
    );
  }
  return agentMcpError('URL_IMPORT_FAILED', `${message} ${URL_IMPORT_FALLBACK_HINT}`, {
    url,
    ...extraDetails,
    fallback_tools: [...URL_IMPORT_FALLBACK_TOOLS],
  });
}

function parseMaxChapters(value: unknown): number {
  if (value === undefined || value === null) return DEFAULT_IMPORT_MAX_CHAPTERS;
  const num = Number(value);
  if (!Number.isFinite(num) || num <= 0) return DEFAULT_IMPORT_MAX_CHAPTERS;
  return Math.min(MAX_IMPORT_CHAPTERS_PER_CALL, Math.trunc(num));
}

const formatFailedChapter = (failed: FailedChapterFetch) => ({
  title: failed.title,
  url: failed.url,
  error: failed.error,
});

export const importBookFromUrlTool: AgentMcpToolSpec = {
  name: 'import_book_from_url',
  description:
    'Fetch and import (or incrementally update) a novel and its chapter contents from a supported site URL (syosetu.org, kakuyomu.jp, ncode.syosetu.com, novel18.syosetu.com). The result lists the chapters whose content was fetched in this call in fetched_chapters (chapter_id, volume_id, title_original, url). If unsupported or blocked by browser CORS, returns guidance to use create_book + add_chapters.',
  category: 'library',
  permission: 'translate_and_edit',
  readOnlyHint: false,
  requiresBookStore: true,
  inputSchema: {
    type: 'object',
    properties: {
      url: { type: 'string', description: 'Novel index page URL.' },
      target_language: {
        type: 'string',
        enum: ['zh-CN', 'zh-TW', 'en-US'],
        description: 'Target translation language (default zh-CN).',
      },
      max_chapters: {
        type: 'number',
        description:
          'Optional maximum number of missing chapters to fetch content for in this call (default 20, max 50). If pending_chapter_count > 0, call import_book_from_url again to resume remaining chapters.',
      },
    },
    required: ['url'],
  },
  execute: async (args) => {
    const url = readTrimmedString(args.url);
    if (!url) {
      return agentMcpError('INVALID_ARGS', 'url must be a non-empty string.');
    }
    const rawLang = typeof args.target_language === 'string' ? args.target_language : 'zh-CN';
    const targetLanguage: AppLocale = isAppLocale(rawLang) ? rawLang : 'zh-CN';

    const result = await importBookFromUrl(url, {
      targetLanguage,
      maxChapters: parseMaxChapters(args.max_chapters),
    });

    if (!result.ok) {
      switch (result.reason) {
        case 'UNSUPPORTED_SITE':
          return agentMcpError(
            'UNSUPPORTED_SITE',
            `URL is not supported by built-in scrapers (${result.supportedSites.join(', ')}). ${URL_IMPORT_FALLBACK_HINT}`,
            {
              url,
              supported_sites: result.supportedSites,
              fallback_tools: [...URL_IMPORT_FALLBACK_TOOLS],
            },
          );
        case 'IMPORT_IN_PROGRESS':
          return agentMcpError(
            'IMPORT_IN_PROGRESS',
            'An import for this URL is already in progress. Wait for the active import to complete before retrying.',
            { url },
          );
        case 'NOVEL_FETCH_FAILED':
          return buildUrlImportFailedError(
            url,
            `Failed to fetch novel from URL: ${result.error}.`,
            { reason: result.error },
          );
        case 'CHAPTER_FETCH_FAILED':
          return buildUrlImportFailedError(
            url,
            'Failed to fetch chapter contents from URL.',
            { failed_chapters: result.failedChapters.map(formatFailedChapter) },
            result.remainingBookId,
          );
        case 'BOOK_DELETED':
          return agentMcpError(
            'BOOK_NOT_FOUND',
            `Book ${result.bookId} was deleted while importing chapter contents.`,
          );
        case 'IMPORT_FAILED':
          return buildUrlImportFailedError(
            url,
            `Failed to import novel from URL: ${result.error}.`,
            { reason: result.error },
            result.remainingBookId,
          );
      }
    }

    const { book } = result;
    return {
      book_id: book.id,
      title: book.title,
      author: book.author ?? '',
      updated_existing: !result.isNewBook,
      volume_count: result.volumes.length,
      chapter_count: countChaptersInVolumes(result.volumes),
      added_chapter_count: result.addedCount,
      fetched_chapter_count: result.savedCount,
      // 本次抓到正文的章节，可直接拿去翻译
      fetched_chapters: describeChapters(book, (chapter) =>
        result.fetchedChapterIds.has(chapter.id),
      ),
      pending_chapter_count: result.pendingCount,
      has_more: result.pendingCount > 0,
      failed_chapters: result.failedChapters.map(formatFailedChapter),
      // 没有正文、但网址不属于该站点的章节：不会去请求，也不计入待抓取
      ...(result.ignoredChapters.length > 0
        ? {
            ignored_chapters: result.ignoredChapters.map((target) => ({
              chapter_id: target.chapterId,
              title: target.title,
              url: target.webUrl,
              reason: 'The chapter URL is not on the site being imported, so it was not fetched.',
            })),
          }
        : {}),
    };
  },
};
