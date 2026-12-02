import type { Chapter, Novel } from 'src/models/novel';
import { ChapterService } from 'src/services/chapter-service';
import { useBookDetailsStore } from 'src/stores/book-details';
import { useContextStore } from 'src/stores/context';
import { findChapterInBook, loadChapterParagraphs } from '../library/book-access';

/**
 * 基底 · 导航：在一本书里确定要去的章节与段落，以及让界面打开它。
 * 两边确定目标用同一个函数；怎么把界面带过去各自不同——外部 Agent 直接改界面状态
 * （openBookView）再跳转路由，站内工具发出导航动作由界面处理。
 */

const APP_PAGE_PATHS = { home: '/', books: '/books' } as const;

/** 不属于某一本书的页面 */
export type AppPageTarget = keyof typeof APP_PAGE_PATHS;

/** 首页、书库的应用内路径 */
export function appPagePath(page: AppPageTarget): string {
  return APP_PAGE_PATHS[page];
}

export type NavigationTargetResult =
  | {
      ok: true;
      /** 要打开的章节；只去书时没有 */
      chapter?: Chapter;
      /** 要定位的段落；确认过它在 chapter 里 */
      paragraphId?: string;
    }
  | { ok: false; reason: 'CHAPTER_NOT_FOUND' | 'PARAGRAPH_NOT_FOUND' };

/**
 * 在一本书里确定导航目标。
 * - 给了章节：章节必须在书里；同时给了段落时，段落必须在这一章里
 * - 只给段落：在整本书里找它所在的章节（正文没有载入的章节从存储读取）
 * - 都没给：目标就是这本书
 */
export async function resolveNavigationTarget(
  book: Novel,
  request: { chapterId?: string; paragraphId?: string },
): Promise<NavigationTargetResult> {
  const { chapterId, paragraphId } = request;
  if (chapterId) {
    const chapter = findChapterInBook(book, chapterId);
    if (!chapter) return { ok: false, reason: 'CHAPTER_NOT_FOUND' };
    if (!paragraphId) return { ok: true, chapter };
    const paragraphs = await loadChapterParagraphs(chapter);
    return paragraphs.some((p) => p.id === paragraphId)
      ? { ok: true, chapter, paragraphId }
      : { ok: false, reason: 'PARAGRAPH_NOT_FOUND' };
  }
  if (paragraphId) {
    const location = await ChapterService.findParagraphLocationAsync(book, paragraphId);
    return location
      ? { ok: true, chapter: location.chapter, paragraphId }
      : { ok: false, reason: 'PARAGRAPH_NOT_FOUND' };
  }
  return { ok: true };
}

/**
 * 让界面打开一本书（可指定章节，以及章节里要定位的段落），返回要跳转的应用内路径。
 * 书籍详情页据此选中章节并滚动到段落；没有指定段落时清掉残留的段落定位。
 * 目标应先用 resolveNavigationTarget 确认存在。
 */
export function openBookView(target: {
  bookId: string;
  chapterId?: string;
  paragraphId?: string;
}): string {
  const { bookId, chapterId, paragraphId } = target;
  const bookDetailsStore = useBookDetailsStore();
  const contextStore = useContextStore();

  if (chapterId) bookDetailsStore.setSelectedChapter(bookId, chapterId);
  if (chapterId && paragraphId) {
    bookDetailsStore.requestParagraphNavigation({ bookId, chapterId, paragraphId });
  } else {
    bookDetailsStore.clearPendingParagraphNavigation();
  }

  contextStore.setCurrentBook(bookId);
  if (chapterId) contextStore.setCurrentChapter(chapterId);
  if (chapterId && paragraphId) contextStore.setSelectedParagraph(paragraphId);

  return `/books/${bookId}`;
}
