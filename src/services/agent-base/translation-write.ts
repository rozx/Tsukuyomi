import type { AppLocale } from 'src/models/locale';
import type { Paragraph } from 'src/models/novel';
import type { ParagraphTranslationEdit } from 'src/services/localization/paragraph-edit';
import { useBooksStore } from 'src/stores/books';

/**
 * 基底 · 译文写入：把一批段落译文的修改（translation-edit 的 buildTranslationEdit 构造）
 * 写进章节。章节标题译文的写入在 book-info 的 updateChapterTitle。
 */

export interface ParagraphTranslationsSaveOptions {
  /** 要求书的目标语言仍是这个语言；写入前被改掉时拒绝写入 */
  expectedBookLanguage?: AppLocale;
}

/**
 * 把一批译文修改写进一章并刷新书库（这一章的正文保持已载入）。
 * @returns 写入之后这一章的全部段落
 */
export function saveParagraphTranslations(
  bookId: string,
  chapterId: string,
  language: AppLocale,
  edits: readonly ParagraphTranslationEdit[],
  options: ParagraphTranslationsSaveOptions = {},
): Promise<Paragraph[]> {
  return useBooksStore().editParagraphTranslations(
    bookId,
    chapterId,
    language,
    edits,
    options.expectedBookLanguage,
  );
}
