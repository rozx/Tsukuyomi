import type { Novel, Volume } from 'src/models/novel';
import type { ParagraphSearchResult } from 'src/models/paragraph-search';
import { ChapterService } from 'src/services/chapter-service';
import { isEmptyOrSymbolOnly } from 'src/utils/text-utils';
import { getLibraryBook } from '../library/book-access';
import type { ParagraphSearchHit } from './paragraph-search';

/**
 * 基底 · 段落：按 ID 定位段落（在哪一卷哪一章第几段）、它在章节里的位置、前后的段落，
 * 以及给搜索命中补上卷章位置。站内工具（get_paragraph_position、get_paragraph_info、
 * get_previous_paragraphs / get_next_paragraphs、find_paragraph_by_keywords、
 * search_paragraphs_by_regex 与译文版本工具）经由这里。
 */

/** 段落及其所在的章、卷；各级序号都从 0 开始 */
export type ParagraphLocation = ParagraphSearchResult;

export type ParagraphLookup =
  | { ok: false; code: 'BOOK_NOT_FOUND' | 'PARAGRAPH_NOT_FOUND' }
  | { ok: true; book: Novel; location: ParagraphLocation };

/**
 * 在书库里的这本书中按 ID 找段落；章节正文不在内存里时从存储读取。
 * 书不在书库里或段落不存在时给出原因。
 */
export async function locateParagraph(
  bookId: string,
  paragraphId: string,
): Promise<ParagraphLookup> {
  const book = getLibraryBook(bookId);
  if (!book) return { ok: false, code: 'BOOK_NOT_FOUND' };
  const location = await ChapterService.findParagraphLocationAsync(book, paragraphId);
  if (!location) return { ok: false, code: 'PARAGRAPH_NOT_FOUND' };
  return { ok: true, book, location };
}

export interface ParagraphPosition {
  /** 段落在章节里是第几段（从 1 开始） */
  number: number;
  /** 章节已加载正文的段落总数；没有时为 0 */
  total: number;
  /** 读到这一段时占全章的百分比（取整）；总数为 0 时为 0 */
  progressPercentage: number;
}

/** 段落在所在章节里的位置 */
export function measureParagraphPosition(location: ParagraphLocation): ParagraphPosition {
  const number = location.paragraphIndex + 1;
  const total = location.chapter.content?.length || 0;
  return {
    number,
    total,
    progressPercentage: total > 0 ? Math.round((number / total) * 100) : 0,
  };
}

/**
 * 一个段落前面或后面的若干段，由近到远，可以跨章跨卷；需要的章节正文从存储读取。
 * 空段落不占名额；只有符号的段落占名额但不返回，所以结果可能少于 count。
 * 段落不存在或没有前后文时为空。
 */
export async function readParagraphNeighbours(
  book: Novel,
  paragraphId: string,
  direction: 'previous' | 'next',
  count: number,
): Promise<ParagraphLocation[]> {
  const results =
    direction === 'previous'
      ? await ChapterService.getPreviousParagraphsAsync(book, paragraphId, count)
      : await ChapterService.getNextParagraphsAsync(book, paragraphId, count);
  return results.filter((result) => !isEmptyOrSymbolOnly(result.paragraph.text));
}

/** 给段落搜索的命中补上卷章位置；章节不在这本书里的命中丢弃 */
export function locateParagraphHits(
  book: Pick<Novel, 'volumes'>,
  hits: readonly ParagraphSearchHit[],
): ParagraphLocation[] {
  const locations = new Map<
    string,
    { volume: Volume; volumeIndex: number; chapterIndex: number }
  >();
  (book.volumes ?? []).forEach((volume, volumeIndex) =>
    (volume.chapters ?? []).forEach((chapter, chapterIndex) =>
      locations.set(chapter.id, { volume, volumeIndex, chapterIndex }),
    ),
  );
  return hits.flatMap((hit) => {
    const location = locations.get(hit.chapter.id);
    return location
      ? [{ paragraph: hit.paragraph, paragraphIndex: hit.index, chapter: hit.chapter, ...location }]
      : [];
  });
}
