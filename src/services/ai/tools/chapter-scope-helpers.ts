import { LocalizedError } from 'src/utils/localized-error';
import { getLibraryBook } from 'src/services/agent-base/library/book-access';
import type { Novel } from 'src/models/novel';

/**
 * 校验关键词数组：必须非空，剔除空白字符串，否则抛错
 * 用于 search_*_by_keywords 类工具的入参校验
 */
export function requireValidKeywords(raw: unknown): string[] {
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new LocalizedError('KEYWORDS_REQUIRED', 'aiEntityFeedback.keywordsRequired');
  }
  const valid = raw.filter((k): k is string => typeof k === 'string' && k.trim().length > 0);
  if (valid.length === 0) {
    throw new LocalizedError('KEYWORDS_REQUIRED', 'aiEntityFeedback.keywordsRequired');
  }
  return valid;
}

/**
 * 同步读取书库（界面正在用的那份）里的书，未找到抛错
 *
 * 注意：读的是基底 `getLibraryBook` 给出的书库状态，与 `book-tools.ts` 中从存储异步读取的
 * 版本不通用。仅用于工具已在书库加载后的场景。
 */
export function resolveBookSync(bookId: string): Novel {
  const book = getLibraryBook(bookId);
  if (!book) {
    throw new LocalizedError('BOOK_NOT_FOUND', 'aiEntityFeedback.bookMissing', { id: bookId });
  }
  return book;
}
