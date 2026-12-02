import type { AppLocale } from 'src/models/locale';
import type { Chapter, Novel } from 'src/models/novel';
import { titleOriginal } from 'src/services/localization/title-edit';
import { findRelatedMemories } from './memories';

/**
 * 基底 · 读取时顺带给出的相关记忆：读一本书、一章、一个段落时，拿什么去找与它相关的记忆。
 * 站内工具（get_book_info、get_chapter_info、get_previous_chapter / get_next_chapter、
 * get_paragraph_info、get_translation_history、get_previous_paragraphs / get_next_paragraphs）
 * 经由这里；带不带、带几条由工具决定。搜索本身是 memories 的 findRelatedMemories：
 * 只带回 ID 与摘要，出错时当作没有。
 */

export type RelatedMemory = { id: string; summary: string };

/** 段落开头取多少个字来找相关记忆 */
const PARAGRAPH_KEYWORD_LENGTH = 20;
/** 段落开头最多分出几个关键词 */
const PARAGRAPH_KEYWORD_COUNT = 3;
const KEYWORD_SEPARATORS = /[\s、。，．！？]+/;

/**
 * 从段落原文里取用来找记忆的关键词：开头 maxLength 个字（按码点及其组合符算，
 * 不切断代理对或重音、浊音），按空白与句读分开，取前几段。空段落没有关键词。
 */
export function paragraphMemoryKeywords(
  text: string,
  maxLength: number = PARAGRAPH_KEYWORD_LENGTH,
): string[] {
  if (!text || text.trim().length === 0) return [];
  const head = (text.trim().match(/\P{M}\p{M}*/gu) ?? []).slice(0, maxLength).join('');
  return head
    .split(KEYWORD_SEPARATORS)
    .filter((part) => part.length > 0)
    .slice(0, PARAGRAPH_KEYWORD_COUNT);
}

/** 与一个段落相关的记忆：用它开头的关键词去找；没有文字或没有关键词时为空 */
export async function findParagraphRelatedMemories(
  bookId: string,
  paragraphText: string | undefined,
  language: AppLocale,
  limit: number,
): Promise<RelatedMemory[]> {
  if (!paragraphText) return [];
  const keywords = paragraphMemoryKeywords(paragraphText);
  if (keywords.length === 0) return [];
  return findRelatedMemories(bookId, keywords, limit, language);
}

/** 与一章相关的记忆：用章节标题的原文去找；标题为空时为空 */
export function findChapterRelatedMemories(
  bookId: string,
  chapter: Pick<Chapter, 'title'>,
  language: AppLocale,
  limit: number,
): Promise<RelatedMemory[]> {
  const original = titleOriginal(chapter.title);
  return findRelatedMemories(bookId, original ? [original] : [], limit, language);
}

/** 与一本书相关的记忆：用书名与作者去找 */
export function findBookRelatedMemories(
  book: Pick<Novel, 'id' | 'title' | 'author'>,
  language: AppLocale,
  limit: number,
): Promise<RelatedMemory[]> {
  const keywords = [book.title, book.author].filter((value): value is string => Boolean(value));
  return findRelatedMemories(book.id, keywords, limit, language);
}
