import { LocalizedError } from 'src/utils/localized-error';
import { useBooksStore } from 'src/stores/books';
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
 * 通过 Pinia books store 同步读取书籍，未找到抛错
 *
 * 注意：使用同步的 `useBooksStore().getBookById`，与 `book-tools.ts` 中基于
 * `BookService.getBookById` 的异步版本不通用。仅用于工具已在 store 初始化后的场景。
 */
export function resolveBookSync(bookId: string): Novel {
  const booksStore = useBooksStore();
  const book = booksStore.getBookById(bookId);
  if (!book) {
    throw new LocalizedError('BOOK_NOT_FOUND', 'aiEntityFeedback.bookMissing', { id: bookId });
  }
  return book;
}
