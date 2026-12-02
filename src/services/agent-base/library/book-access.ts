import type { Chapter, Novel, Paragraph } from 'src/models/novel';
import { BookService } from 'src/services/book-service';
import { ChapterContentService } from 'src/services/chapter-content-service';
import { ChapterService } from 'src/services/chapter-service';
import { useBooksStore } from 'src/stores/books';
import { useContextStore } from 'src/stores/context';
import { findChapterById } from 'src/utils/book-chapters';

/**
 * 基底 · 读书里的章节与正文、写入之后刷新书库。站内工具、外部 Agent（MCP）的工具与界面
 * 都用这几个函数，不各写一份。
 */

/** 从存储读取一本书（已提交的状态）；不存在时为 undefined */
export function loadStoredBook(bookId: string, loadContent = false): Promise<Novel | undefined> {
  return BookService.getBookById(bookId, loadContent);
}

/** 书库（界面正在用的那份）里的这本书；不存在时为 undefined */
export function getLibraryBook(bookId: string): Novel | undefined {
  return useBooksStore().getBookById(bookId);
}

/** 按章节 ID 在书的各卷里找章节（重复时取第一个）；找不到时为 null */
export function findChapterInBook(book: Pick<Novel, 'volumes'>, chapterId: string): Chapter | null {
  return findChapterById(book, chapterId)?.chapter ?? null;
}

/** 章节的全部段落：已在内存里的直接用，否则从存储读取；没有正文时为空数组 */
export async function loadChapterParagraphs(chapter: Chapter): Promise<Paragraph[]> {
  if (chapter.content !== undefined) return chapter.content;
  return (await ChapterContentService.loadChapterContent(chapter.id)) ?? [];
}

/**
 * 带正文的章节：正文已在内存里时原样返回，否则从存储读取（没有正文时为空章节）。
 * 不改动传入的章节。
 */
export function loadChapterWithContent(chapter: Chapter): Promise<Chapter> {
  return ChapterService.loadChapterContent(chapter);
}

/**
 * 从存储重新读取一本书并更新书库，让指定的一章正文留在书库里
 * （界面上针对某一章的任务写入之后用；这一章不一定是现在打开的那一章）。
 */
export function refreshBookWithChapter(
  bookId: string,
  chapterId: string,
): Promise<Novel | undefined> {
  return useBooksStore().refreshBookFromStorage(bookId, chapterId);
}

/** 界面上正打开着这本书的哪一章；没有打开这本书、或没有打开章节时为 null */
export function getOpenChapterId(bookId: string): string | null {
  const contextStore = useContextStore();
  return contextStore.currentBookId === bookId ? contextStore.currentChapterId : null;
}

/**
 * 从存储重新读取一本书并更新书库（工具写入之后刷新界面用）。
 * 用户正打开这本书的某一章时保持该章正文已加载：只按被修改的章节去刷新，
 * 会让界面上打开着的另一章失去正文。
 */
export async function refreshBookKeepingOpenChapter(bookId: string): Promise<Novel | undefined> {
  return useBooksStore().refreshBookFromStorage(bookId, getOpenChapterId(bookId) ?? undefined);
}
