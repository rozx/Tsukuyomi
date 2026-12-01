import type { AppLocale } from 'src/models/locale';
import { BookExecutionGuard, type BookExecutionOwner } from 'src/services/book-execution-guard';
import { GlobalConfig } from 'src/services/global-config-cache';
import { useBooksStore } from 'src/stores/books';
import { useContextStore } from 'src/stores/context';
import { getUiLocale } from './app-context';
import { getLibraryBook } from './book-access';

/**
 * 基底 · 站内任务一次执行的外围：占用一本书再执行、这次执行用的语言、用户正打开的位置，
 * 以及任务开头要读的书籍级资料与开关。任务管线（ai/tasks）经由这里取，不自己读各个 store；
 * 提示词怎么写、占用者叫什么名字、书不在时提示什么由管线决定。
 */

// ---- 占用一本书再执行 ----

export interface BookWriteExecution {
  bookId: string;
  /** 用户正打开的章节：记在占用者身上，刷新书库时保持它的正文已载入 */
  chapterId?: string | undefined;
  /** 占用者的身份：别的页面看到这本书被占用时显示它 */
  owner: Pick<BookExecutionOwner, 'label' | 'labelKey' | 'labelValues'>;
  /** 拿到占用之后发现书已经不在存储里时抛出的错误（各通道给自己的提示） */
  bookMissing: () => Error;
}

/**
 * 占用一本书执行一段可能写回书库的工作（模型等待与工具保存都在占用之内）。
 * 拿到占用之后、开始之前先从存储刷新书库里的这本书；书已经不在时不执行。
 * 书正被独占提交时由占用机制抛出 TARGET_BUSY。
 */
export function runBookWriteExecution<T>(
  execution: BookWriteExecution,
  run: () => Promise<T>,
): Promise<T> {
  const { bookId, chapterId } = execution;
  return BookExecutionGuard.write(
    bookId,
    { ...execution.owner, ...(chapterId ? { chapterId } : {}) },
    run,
    async () => {
      const book = await useBooksStore().refreshBookFromStorage(bookId, chapterId);
      if (!book) throw execution.bookMissing();
    },
  );
}

// ---- 这次执行用的语言 ----

/**
 * 新一次执行用的语言：现在的界面语言，加上这本书的目标语言。
 * 没有书时以界面语言为目标语言；书不在书库里或没有设目标语言时为简中。
 */
export function resolveCurrentLanguages(bookId: string | null): {
  uiLocale: AppLocale;
  targetLanguage: AppLocale;
} {
  const uiLocale = getUiLocale();
  return {
    uiLocale,
    targetLanguage: bookId ? (getLibraryBook(bookId)?.targetLanguage ?? 'zh-CN') : uiLocale,
  };
}

// ---- 用户正打开的位置 ----

/** 用户正打开的书与章节、选中与鼠标所在的段落 */
export interface OpenContext {
  currentBookId: string | null;
  currentChapterId: string | null;
  hoveredParagraphId: string | null;
  selectedParagraphId: string | null;
}

/** 读取用户正打开的位置（聊天助手开始一次执行时取一次，执行期间不再跟着界面变） */
export function readOpenContext(): OpenContext {
  return useContextStore().getContext;
}

// ---- 任务开头读的书籍级资料与开关 ----

/** 提示词开头介绍这本书用的资料 */
export interface BookBrief {
  title?: string;
  description?: string;
  tags?: string[];
  skipAskUser?: boolean;
}

/** 读取书籍资料（书库还没载入时先载入）；书不存在时为 null */
export function readBookBrief(bookId: string): Promise<BookBrief | null> {
  return GlobalConfig.getBookContextSource(bookId);
}

/** 这本书是否设置了「跳过 AI 追问」（书库还没载入时先载入） */
export function isAskUserSkippedForBook(bookId: string): Promise<boolean> {
  return GlobalConfig.isSkipAskUserEnabledForBook(bookId);
}

/** 这本书是否要求提交译文时校验原文开头（original_text_prefix）；默认不校验 */
export function isOriginalTextValidatedForBook(bookId: string): boolean {
  return getLibraryBook(bookId)?.enableOriginalTextValidation === true;
}
