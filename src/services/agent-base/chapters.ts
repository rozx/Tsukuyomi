import type { AppLocale } from 'src/models/locale';
import type { Chapter, Novel, Paragraph, Volume } from 'src/models/novel';
import { ChapterService } from 'src/services/chapter-service';
import {
  moveChapters as moveChaptersInLibrary,
  moveChaptersParameters,
  readMoveChaptersRequest,
  type MoveChaptersFailure,
  type MoveChaptersPlan,
  type MoveChaptersRequest,
} from 'src/services/library-structure/move-chapters';
import { getLibraryBook, loadChapterParagraphs } from './book-access';
import { countChapterProgress } from './chapter-progress';

/**
 * 基底 · 章节：章节列表、按卷取章节、相邻章节、分页读正文，以及移动章节。
 * 站内工具（list_chapters、list_chapters_by_volume、get_chapter_info、
 * get_previous_chapter / get_next_chapter、move_chapters）经由这里；工具只决定分页的默认值、
 * 把结果写成自己的响应。
 */

/** 按卷章顺序列出书里的全部章节；旧数据里空的卷、空的章节项跳过 */
export function listBookChapters(book: Pick<Novel, 'volumes'>): Chapter[] {
  return (book.volumes ?? []).flatMap((volume) => (volume?.chapters ?? []).filter(Boolean));
}

/** 取出指定的卷，按书里的顺序；不存在的 ID 忽略 */
export function pickVolumes(book: Pick<Novel, 'volumes'>, volumeIds: readonly string[]): Volume[] {
  return (book.volumes ?? []).filter((volume) => volumeIds.includes(volume.id));
}

export interface ChapterLocation {
  chapter: Chapter;
  /** 章节所在的卷 */
  volume: Volume;
}

/**
 * 前一章 / 后一章：同一卷里相邻的优先，否则取前面最近一个非空卷的最后一章、
 * 或后面最近一个非空卷的第一章。没有相邻章节或章节不存在时为 null。
 */
export function findAdjacentChapter(
  book: Pick<Novel, 'volumes'>,
  chapterId: string,
  direction: 'previous' | 'next',
): ChapterLocation | null {
  const novel = book as Novel;
  const found =
    direction === 'previous'
      ? ChapterService.getPreviousChapter(novel, chapterId)
      : ChapterService.getNextChapter(novel, chapterId);
  return found ? { chapter: found.chapter, volume: found.volume } : null;
}

/**
 * 章节的段落数与翻译进度。paragraphCount 是全部段落数（含空段落），分页按它算；
 * translatableCount 与 translatedCount 取自 chapter-progress 的进度定义（空段落不计，
 * 目标语言下选用的译文非空才算已译），与外部 Agent 的工具看到的数字一致。
 */
export interface ChapterStats {
  paragraphCount: number;
  translatableCount: number;
  translatedCount: number;
}

function countParagraphStats(paragraphs: readonly Paragraph[], language: AppLocale): ChapterStats {
  const progress = countChapterProgress(paragraphs, language);
  return {
    paragraphCount: paragraphs.length,
    translatableCount: progress.total,
    translatedCount: progress.translated,
  };
}

/** 统计一章已在内存里的正文，不读存储；正文没有加载时都是 0 */
export function countLoadedChapterStats(chapter: Chapter, language: AppLocale): ChapterStats {
  return countParagraphStats(chapter.content ?? [], language);
}

export interface ChapterPage {
  /** 整章的统计（不只是这一页） */
  stats: ChapterStats;
  /** 这一页的段落 */
  paragraphs: Paragraph[];
  /** 这一页实际的起点（超出末尾时停在末尾） */
  offset: number;
  /** 这一页之后的下一个位置 */
  end: number;
  hasMore: boolean;
}

/**
 * 读一章正文的一页：正文不在内存里时从存储读取（不改动传入的章节）。
 * offset 与 limit 由调用方按自己的默认值与上限算好。
 */
export async function readChapterPage(
  chapter: Chapter,
  language: AppLocale,
  paging: { offset: number; limit: number },
): Promise<ChapterPage> {
  const all = await loadChapterParagraphs(chapter);
  const offset = Math.min(paging.offset, all.length);
  const end = Math.min(offset + paging.limit, all.length);
  return {
    stats: countParagraphStats(all, language),
    paragraphs: all.slice(offset, end),
    offset,
    end,
    hasMore: end < all.length,
  };
}

export interface ChapterMoveResult extends MoveChaptersPlan {
  /** 移动之后书库里的这本书（呈现各章标题用） */
  book: Novel | undefined;
}

/**
 * 移动章节（调整卷内顺序、移到另一卷或新建的卷）并写入书库；顺序没有变化时不写入。
 * 失败时给出原因与出问题的 ID。
 */
export async function moveBookChapters(
  bookId: string,
  request: MoveChaptersRequest,
): Promise<ChapterMoveResult | MoveChaptersFailure> {
  const result = await moveChaptersInLibrary(bookId, request);
  return result.ok ? { ...result, book: getLibraryBook(bookId) } : result;
}

/** move_chapters 工具的参数定义与读法：站内与外部的同名工具参数相同，共用一份 */
export { moveChaptersParameters, readMoveChaptersRequest };
