import type { Chapter, Novel, Paragraph } from 'src/models/novel';
import { BookService } from 'src/services/book-service';
import { ChapterContentService } from 'src/services/chapter-content-service';
import { ChapterService } from 'src/services/chapter-service';
import { useBooksStore } from 'src/stores/books';
import { useCloudSyncStore } from 'src/stores/cloud-sync';
import { useContextStore } from 'src/stores/context';
import { findChapterById } from 'src/utils/book-chapters';

/**
 * 基底 · 读书里的章节与正文、写入之后刷新书库。站内工具、外部 Agent（MCP）的工具、
 * 后台任务管线与界面都用这几个函数，不各写一份。
 */

function getUnlockedCloudSyncStore(): ReturnType<typeof useCloudSyncStore> | null {
  try {
    const store = useCloudSyncStore();
    return store.isUnlocked ? store : null;
  } catch {
    return null;
  }
}

function findBookIdForChapter(chapterId: string): string | undefined {
  try {
    const booksStore = useBooksStore();
    for (const book of booksStore.books) {
      if (findChapterById(book, chapterId)) return book.id;
    }
  } catch {
    // 独立单测未挂载书库状态时忽略
  }
  return undefined;
}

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

/**
 * Cloud-Backed Local-First 共享章节正文加载入口（阅读页、后台任务管线、Agent 工具共用）：
 * - 当云端密文库已解锁且本地缓存缺失或已被标记 `remoteNeedsFetch` 时，按需从云端拉取并写入热缓存；
 * - 离线、云端暂不可达或未解锁时优雅降级读取本地 IndexedDB 缓存。
 */
export async function loadBookChapterParagraphs(
  bookId: string | undefined,
  chapterId: string,
  existingContent?: Paragraph[],
): Promise<Paragraph[] | undefined> {
  const cloudStore = getUnlockedCloudSyncStore();
  if (cloudStore && bookId) {
    const needsCloud =
      existingContent === undefined || (await cloudStore.isChapterRemotePending(bookId, chapterId));
    if (needsCloud) {
      try {
        const paragraphs = await cloudStore.fetchChapterOnDemand(bookId, chapterId);
        if (paragraphs !== undefined) {
          return paragraphs;
        }
      } catch (err) {
        console.warn('[cloud-sync] 按需拉取章节失败，降级使用本地缓存:', err);
      }
    }
  }
  if (existingContent !== undefined) return existingContent;
  return ChapterContentService.loadChapterContent(chapterId);
}

/** 按章节 ID 读取正文段落（若云端密文库已解锁，自动反查所属 bookId 以支持云端按需拉取） */
export async function loadChapterParagraphsById(
  chapterId: string,
): Promise<Paragraph[] | undefined> {
  if (!getUnlockedCloudSyncStore()) {
    return ChapterContentService.loadChapterContent(chapterId);
  }
  return loadBookChapterParagraphs(findBookIdForChapter(chapterId), chapterId);
}

/** 章节的全部段落：云同步已解锁时优先校验/按需拉取云端版本，否则直接用内存或本地存储；没有正文时为空数组 */
export async function loadChapterParagraphs(
  chapter: Chapter,
  bookId?: string,
): Promise<Paragraph[]> {
  if (!getUnlockedCloudSyncStore()) {
    if (chapter.content !== undefined) return chapter.content;
    return (await ChapterContentService.loadChapterContent(chapter.id)) ?? [];
  }
  const resolvedBookId = bookId ?? findBookIdForChapter(chapter.id);
  return (await loadBookChapterParagraphs(resolvedBookId, chapter.id, chapter.content)) ?? [];
}

/**
 * 带正文的章节：云同步已解锁时优先走云端按需拉取与失效复验，否则正文已在内存里时原样返回或从本地读取。
 * 不改动传入的章节。
 */
export async function loadChapterWithContent(chapter: Chapter, bookId?: string): Promise<Chapter> {
  if (getUnlockedCloudSyncStore()) {
    const resolvedBookId = bookId ?? findBookIdForChapter(chapter.id);
    if (resolvedBookId) {
      const paragraphs = await loadBookChapterParagraphs(
        resolvedBookId,
        chapter.id,
        chapter.content,
      );
      if (paragraphs !== undefined) {
        return {
          ...chapter,
          content: paragraphs,
          contentLoaded: true,
        };
      }
    }
  }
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
