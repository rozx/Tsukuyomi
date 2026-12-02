import type { AppLocale } from 'src/models/locale';
import type { Chapter, Novel, Paragraph } from 'src/models/novel';
import { BookService } from 'src/services/book-service';
import type { ParagraphTranslationEdit } from 'src/services/localization/paragraph-edit';
import { useBooksStore } from 'src/stores/books';
import { loadChapterParagraphs, refreshBookKeepingOpenChapter } from '../library/book-access';
import { updateChapterTitle } from '../library/book-info';
import { countChapterProgress, type ChapterProgress } from '../chapters/chapter-progress';
import { reviewChapterSubmission } from './translation-checks';
import { buildTranslationEdit } from './translation-edit';
import {
  validateTranslationSubmission,
  type SubmissionValidationOptions,
  type SubmissionValidationResult,
} from './translation-submission';

/**
 * 基底 · 译文写入：把一批段落译文的修改（translation-edit 的 buildTranslationEdit 构造）
 * 写进章节，以及「提交一批译文」从校验到写入的整个过程（submitChapterTranslations）。
 * 章节标题译文的写入在 book-info 的 updateChapterTitle。
 */

export interface ParagraphTranslationsSaveOptions {
  /** 要求书的目标语言仍是这个语言；写入前被改掉时拒绝写入 */
  expectedBookLanguage?: AppLocale | undefined;
  /**
   * 写入后书库里留哪一章的正文。
   * writtenChapter（默认）：写入的这一章（提交译文、任务结果：流程正在读写这一章）。
   * openChapter：界面打开着的那一章（针对单个段落的版本操作：改的不一定是打开的那一章，
   * 只留被改的章节会让界面上打开着的另一章失去正文）；没有打开这本书时不留正文。
   */
  keepLoaded?: 'writtenChapter' | 'openChapter';
}

/**
 * 把一批译文修改写进一章并刷新书库。段落译文的单章写入只有这一个入口：提交译文、任务结果与
 * 译文版本的增改选删（translation-versions）都经由这里，写一次存储、刷新一次书库。
 * @returns 写入之后这一章的全部段落
 */
export async function saveParagraphTranslations(
  bookId: string,
  chapterId: string,
  language: AppLocale,
  edits: readonly ParagraphTranslationEdit[],
  options: ParagraphTranslationsSaveOptions = {},
): Promise<Paragraph[]> {
  if (options.keepLoaded !== 'openChapter') {
    return useBooksStore().editParagraphTranslations(
      bookId,
      chapterId,
      language,
      edits,
      options.expectedBookLanguage,
    );
  }
  // 书库的写入动作固定留下被写入的那一章；要留打开着的那一章时在这里写入并按它刷新，
  // 不为此多刷新一次
  const saved = await BookService.editParagraphTranslations(
    bookId,
    chapterId,
    language,
    edits,
    options.expectedBookLanguage,
  );
  await refreshBookKeepingOpenChapter(bookId);
  return saved.content;
}

export interface ChapterSubmissionOptions {
  /** 校验时打开哪些规则（见 translation-submission；目标语言就是提交的语言） */
  validation: Omit<SubmissionValidationOptions, 'targetLanguage'>;
  /** append：各段追加新版本并选用；overwrite：就地改写当前选用的版本（没有时改为追加） */
  mode: 'append' | 'overwrite';
  /** 新版本与标题译文记在哪个模型名下 */
  modelId: string;
  /** 一并写入的章节标题译文；空或省略时不改标题 */
  titleTranslation?: string | undefined;
  /** 要求书的目标语言仍是这个语言；写入前被改掉时拒绝写入 */
  expectedBookLanguage?: AppLocale | undefined;
}

export interface ChapterSubmissionResult {
  /** 校验结果：通过的、没通过的、提醒与纠正过的段落 ID（只有代码与数据） */
  validation: SubmissionValidationResult;
  /** 写入了多少段 */
  savedCount: number;
  /** 写入之后这一章的全部段落；什么都没写时是原样 */
  paragraphs: Paragraph[];
  /** 写入之后对这批译文做的机械校验（translation-checks）的提醒；只是提醒，译文已经保存 */
  reviewNotes: string[];
  /** 是否写入了章节标题译文 */
  titleUpdated: boolean;
  /** 写入之后这一章的进度 */
  progress: ChapterProgress;
}

/**
 * 提交一批译文：按调用方打开的规则校验，通过的条目一次写进这一章，写入之后做机械校验，
 * 最后写入一并给出的标题译文。没通过校验的条目不影响通过的；没有条目通过时不写正文。
 * @param items 工具参数里的条目，原样传入（见 validateTranslationSubmission）
 */
export async function submitChapterTranslations(
  book: Pick<Novel, 'id' | 'volumes' | 'terminologies' | 'characterSettings'>,
  chapter: Chapter,
  language: AppLocale,
  items: readonly unknown[],
  options: ChapterSubmissionOptions,
): Promise<ChapterSubmissionResult> {
  const { modelId, expectedBookLanguage } = options;
  const before = await loadChapterParagraphs(chapter);
  const validation = validateTranslationSubmission(before, items, {
    ...options.validation,
    targetLanguage: language,
  });
  const edits = validation.accepted.map((item) =>
    buildTranslationEdit(item.paragraph, item.text, { mode: options.mode, language, modelId }),
  );

  let paragraphs = before;
  let reviewNotes: string[] = [];
  if (edits.length > 0) {
    paragraphs = await saveParagraphTranslations(
      book.id,
      chapter.id,
      language,
      edits,
      expectedBookLanguage ? { expectedBookLanguage } : {},
    );
    reviewNotes = await reviewChapterSubmission({
      book,
      chapter,
      chapterParagraphs: paragraphs,
      batch: validation.accepted.map((item) => ({
        id: item.paragraph.id,
        original: item.paragraph.text,
        translation: item.text,
      })),
      language,
    });
  }

  const titleTranslation = options.titleTranslation?.trim() ?? '';
  if (titleTranslation) {
    // 正在读写这一章的正文：改完标题后让它留在书库里
    await updateChapterTitle(
      book.id,
      chapter,
      language,
      { translation: titleTranslation },
      {
        aiModelId: modelId,
        keepChapterLoaded: true,
        ...(expectedBookLanguage ? { expectedBookLanguage } : {}),
      },
    );
  }

  return {
    validation,
    savedCount: edits.length,
    paragraphs,
    reviewNotes,
    titleUpdated: titleTranslation.length > 0,
    progress: countChapterProgress(paragraphs, language),
  };
}
