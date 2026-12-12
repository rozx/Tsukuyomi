import { isLocalEmbeddingAvailable } from '../tooling/tool-availability';
import { TOOL_LIMITS } from '../tooling/tool-catalog';
import type { AppLocale } from 'src/models/locale';
import {
  ChapterEmbeddingService,
  createChapterDiagnostics,
} from 'src/services/chapter-embedding-service';
import { EmbeddingService } from 'src/services/embedding-service';
import { isMobileDevice } from 'src/utils/platform';

/**
 * 基底 · 按语义找章节：能不能用（本地嵌入是否开启、模型是否就绪）与条数上限的处理。
 * 站内的 query_chapter 与外部 Agent（MCP）的 search_chapters 都走这里，各自只负责
 * 把不可用的原因写成自己的错误文字。
 */

export type ChapterSearchAvailability =
  | { available: true }
  /** 本地嵌入没有启用：手机上不提供，或用户在设置里关着 */
  | { available: false; reason: 'mobile_device' | 'user_disabled' }
  /** 嵌入模型还没准备好，稍后可以重试 */
  | {
      available: false;
      reason: 'not_ready';
      status: ReturnType<typeof EmbeddingService.getStatus>;
    };

/** 现在能不能按语义找章节；不能时给出原因 */
export function checkChapterSearchAvailability(): ChapterSearchAvailability {
  if (!isLocalEmbeddingAvailable()) {
    return { available: false, reason: isMobileDevice() ? 'mobile_device' : 'user_disabled' };
  }
  if (!EmbeddingService.isReady()) {
    return { available: false, reason: 'not_ready', status: EmbeddingService.getStatus() };
  }
  return { available: true };
}

const DEFAULT_CHAPTER_SEARCH_LIMIT = TOOL_LIMITS.chapterSearch.default;
const MAX_CHAPTER_SEARCH_LIMIT = TOOL_LIMITS.chapterSearch.max;

export interface ChapterSearchLimitOptions {
  /** 没有给条数或条数不合法时用它（默认 5） */
  defaultLimit?: number;
  /** 条数上限（默认 20） */
  maxLimit?: number;
}

/** 返回的章节数：缺省或不合法（不是数字、负数）时用默认值，取整后限制在 1 到上限之间 */
export function resolveChapterSearchLimit(
  value: unknown,
  options: ChapterSearchLimitOptions = {},
): number {
  const fallback = options.defaultLimit ?? DEFAULT_CHAPTER_SEARCH_LIMIT;
  const max = options.maxLimit ?? MAX_CHAPTER_SEARCH_LIMIT;
  const given = value === undefined || value === null ? NaN : Number(value);
  const limit = Number.isFinite(given) && given >= 0 ? Math.trunc(given) : fallback;
  return Math.min(max, Math.max(1, limit));
}

/**
 * 找出与一句自然语言描述最相关的章节（语义 + 关键词混合排序）。
 * 调用前先用 checkChapterSearchAvailability 确认可用。
 */
export async function queryRelevantChapters(
  bookId: string,
  query: string,
  language: AppLocale,
  options: ChapterSearchLimitOptions & {
    limit?: unknown;
    subqueries?: unknown;
    contrast?: unknown;
    rerank?: unknown;
  } = {},
) {
  let diagnostics = createChapterDiagnostics();
  const matches = await ChapterEmbeddingService.queryChapters(
    bookId,
    query,
    resolveChapterSearchLimit(options.limit, options),
    language,
    {
      subqueries: options.subqueries,
      contrast: options.contrast,
      ...(options.rerank === false ? { rerank: false } : {}),
      report: (result) => {
        diagnostics = result;
      },
    },
  );
  return { matches, diagnostics };
}
