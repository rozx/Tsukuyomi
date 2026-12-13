import type { LocationQuery, RouteLocationRaw } from 'vue-router';

/** 设定笔记合并页的三个页签 */
export const BOOK_NOTES_TABS = ['terms', 'characters', 'memory'] as const;

export type BookNotesTab = (typeof BOOK_NOTES_TABS)[number];

export const DEFAULT_BOOK_NOTES_TAB: BookNotesTab = 'terms';

/** 严格判断是否为合法的设定笔记页签值 */
export function isBookNotesTab(value: unknown): value is BookNotesTab {
  return typeof value === 'string' && (BOOK_NOTES_TABS as readonly string[]).includes(value);
}

/** 归一化 query.tab（支持单值、数组、大小写不敏感；缺失或非法时回退默认页签） */
export function parseBookNotesTab(
  queryTab: unknown,
  fallback: BookNotesTab = DEFAULT_BOOK_NOTES_TAB,
): BookNotesTab {
  const candidates = Array.isArray(queryTab) ? queryTab : [queryTab];
  for (const item of candidates) {
    if (typeof item !== 'string') continue;
    const normalized = item.trim().toLowerCase();
    if (isBookNotesTab(normalized)) return normalized;
  }
  return fallback;
}

/** 构造设定笔记合并页的目标路由对象 */
export function buildBookNotesRoute(bookId: string, tab: BookNotesTab): RouteLocationRaw {
  return {
    path: `/books/${bookId}/settings/notes`,
    query: { tab },
  };
}

/** 将历史路径 /books/:id/settings/(terms|characters|memory) 重定向至统一路由并保留其余 query */
export function buildLegacyBookSettingRedirect(
  id: string | string[] | undefined,
  legacyTab: unknown,
  existingQuery: LocationQuery = {},
): RouteLocationRaw {
  const rawId = Array.isArray(id) ? id[0] : id;
  const bookId = typeof rawId === 'string' ? rawId : '';
  const tab = parseBookNotesTab(legacyTab, DEFAULT_BOOK_NOTES_TAB);
  return {
    path: `/books/${bookId}/settings/notes`,
    query: {
      ...existingQuery,
      tab,
    },
  };
}
