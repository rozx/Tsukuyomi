import type { AppLocale } from 'src/models/locale';
import type { Chapter, Novel, Paragraph, Volume } from 'src/models/novel';
import { ChapterService } from 'src/services/chapter-service';
import {
  moveChapters as moveChaptersInLibrary,
  type MoveChaptersFailure,
  type MoveChaptersPlan,
  type MoveChaptersRequest,
} from 'src/services/agent-base/chapters/move-chapters';
import { matchImportParagraphs } from 'src/services/import/import-paragraph-matching';
import { getLanguageTranslation } from 'src/services/localization/selection';
import { useBooksStore } from 'src/stores/books';
import { UniqueIdGenerator } from 'src/utils/id-generator';
import { isEmptyParagraph } from 'src/utils/text-utils';
import { findChapterInBook, getLibraryBook, loadChapterParagraphs } from '../library/book-access';
import { countChapterProgress } from './chapter-progress';
import { fuzzyMatchIndexes } from '../tooling/keyword-match';

/**
 * 基底 · 章节：章节列表、按卷取章节、相邻章节、分页读正文、移动章节，以及界面目录上的
 * 新建卷、删除卷章与改写一章的原文。
 * 站内工具（list_chapters、list_chapters_by_volume、get_chapter_info、
 * get_previous_chapter / get_next_chapter、move_chapters）与外部 Agent 的 get_chapter_paragraphs
 * 经由这里；工具只决定分页的默认值、把结果写成自己的响应。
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

export interface ChapterParagraphFilter {
  /** 从整章的第几段起找（含空段落的下标）；fromEnd 时不看 */
  startIndex: number;
  /** 最多取多少段 */
  limit: number;
  /** 只取原文或目标语言下选用的译文里出现这个关键词的段落（不区分大小写）；空或省略时不筛 */
  keyword?: string | undefined;
  /** 关键词写法略有出入也算命中（见 keyword-match） */
  fuzzy?: boolean | undefined;
  /** 空段落不取，也不占名额 */
  skipEmpty?: boolean | undefined;
  /** 取符合条件的最后 limit 段，仍按阅读顺序 */
  fromEnd?: boolean | undefined;
}

export interface ChapterParagraphSelection {
  /** 选出的段落及其在整章段落（含空段落）里的下标，按阅读顺序 */
  entries: Array<{ index: number; paragraph: Paragraph }>;
  /** 符合条件的段落是否比选出的多 */
  hasMore: boolean;
  /** 向后读时下一次的起点；没有更多、或从末尾读（更早的内容由调用方自己指定起点）时为 null */
  nextStartIndex: number | null;
}

/** 按起点、关键词、是否跳过空段落，从一章的段落里取出一页（向后读，或取末尾的几段） */
export function selectChapterParagraphs(
  paragraphs: readonly Paragraph[],
  language: AppLocale,
  filter: ChapterParagraphFilter,
): ChapterParagraphSelection {
  const keyword = (filter.keyword ?? '').toLowerCase();
  const translationOf = (paragraph: Paragraph): string =>
    getLanguageTranslation(paragraph, language)?.translation ?? '';
  // 模糊筛选一次算出命中的段落；精确筛选逐段判断
  const fuzzyHits =
    keyword && filter.fuzzy
      ? new Set(fuzzyMatchIndexes(paragraphs, (p) => [p.text, translationOf(p)], keyword))
      : null;
  const matchesKeyword = (paragraph: Paragraph, index: number): boolean => {
    if (!keyword) return true;
    if (fuzzyHits) return fuzzyHits.has(index);
    return (
      paragraph.text.toLowerCase().includes(keyword) ||
      translationOf(paragraph).toLowerCase().includes(keyword)
    );
  };

  // 先找出范围内符合条件的段落，再按方向截取
  const matched: number[] = [];
  for (let i = filter.fromEnd ? 0 : filter.startIndex; i < paragraphs.length; i++) {
    const paragraph = paragraphs[i]!;
    if (filter.skipEmpty && isEmptyParagraph(paragraph.text)) continue;
    if (matchesKeyword(paragraph, i)) matched.push(i);
  }
  const selected = filter.fromEnd ? matched.slice(-filter.limit) : matched.slice(0, filter.limit);
  const hasMore = matched.length > selected.length;
  return {
    entries: selected.map((index) => ({ index, paragraph: paragraphs[index]! })),
    hasMore,
    nextStartIndex: hasMore && !filter.fromEnd ? selected[selected.length - 1]! + 1 : null,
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

type BookStructureFailure<Code extends string> = { ok: false; code: 'BOOK_NOT_FOUND' | Code };

/** 新建一卷加到书的末尾；标题去掉首尾空白，不能为空 */
export async function addVolumeToBook(
  bookId: string,
  title: string,
): Promise<BookStructureFailure<'TITLE_REQUIRED'> | { ok: true; volume: Volume }> {
  const book = getLibraryBook(bookId);
  if (!book) return { ok: false, code: 'BOOK_NOT_FOUND' };
  if (!title.trim()) return { ok: false, code: 'TITLE_REQUIRED' };
  const volumes = ChapterService.addVolume(book, title);
  await useBooksStore().updateBook(bookId, { volumes, lastEdited: new Date() });
  return { ok: true, volume: volumes[volumes.length - 1]! };
}

/** 从书里删除一章（正文一并删除）；带回被删的章节与它原先所在的卷 */
export async function removeChapterFromBook(
  bookId: string,
  chapterId: string,
): Promise<
  BookStructureFailure<'CHAPTER_NOT_FOUND'> | { ok: true; chapter: Chapter; volumeId: string }
> {
  const book = getLibraryBook(bookId);
  if (!book) return { ok: false, code: 'BOOK_NOT_FOUND' };
  const volume = (book.volumes ?? []).find((item) =>
    (item.chapters ?? []).some((chapter) => chapter.id === chapterId),
  );
  const chapter = volume?.chapters?.find((item) => item.id === chapterId);
  if (!volume || !chapter) return { ok: false, code: 'CHAPTER_NOT_FOUND' };
  await useBooksStore().updateBook(bookId, {
    volumes: ChapterService.deleteChapter(book, chapterId),
    lastEdited: new Date(),
  });
  return { ok: true, chapter, volumeId: volume.id };
}

/** 从书里删除一卷，连同卷里的章节；带回被删的卷 */
export async function removeVolumeFromBook(
  bookId: string,
  volumeId: string,
): Promise<BookStructureFailure<'VOLUME_NOT_FOUND'> | { ok: true; volume: Volume }> {
  const book = getLibraryBook(bookId);
  if (!book) return { ok: false, code: 'BOOK_NOT_FOUND' };
  const volume = (book.volumes ?? []).find((item) => item.id === volumeId);
  if (!volume) return { ok: false, code: 'VOLUME_NOT_FOUND' };
  await useBooksStore().updateBook(bookId, {
    volumes: ChapterService.deleteVolume(book, volumeId),
    lastEdited: new Date(),
  });
  return { ok: true, volume };
}

export interface ChapterOriginalTextResult {
  ok: true;
  /** 改写之后这一章的全部段落 */
  paragraphs: Paragraph[];
  /** 写入的卷章结构：这一章带着新的正文 */
  volumes: Volume[];
}

/**
 * 把一章的原文整体改写成给出的文字：每一行是一个段落，空行保留为空段落。
 * 原文没有变的段落按文字对应回原来的段落，保留 ID 与各语言的译文；插入、移动、拆分与合并
 * 不会按位置把译文移给别的段落。新出现的行是没有译文的新段落。
 */
export async function replaceChapterOriginalText(
  bookId: string,
  chapterId: string,
  text: string,
): Promise<BookStructureFailure<'CHAPTER_NOT_FOUND'> | ChapterOriginalTextResult> {
  const book = getLibraryBook(bookId);
  if (!book) return { ok: false, code: 'BOOK_NOT_FOUND' };
  const chapter = findChapterInBook(book, chapterId);
  if (!chapter) return { ok: false, code: 'CHAPTER_NOT_FOUND' };

  const existing = await loadChapterParagraphs(chapter);
  const ids = new UniqueIdGenerator(existing.map((paragraph) => paragraph.id));
  const matched = await matchImportParagraphs({
    scopeId: chapterId,
    old: existing.map((paragraph) => ({ chapterId, paragraph })),
    next: text.split('\n').map((line, index) => ({
      key: String(index),
      chapterId,
      text: line,
      newId: ids.generate(),
    })),
  });
  const paragraphs = matched.paragraphs.map((entry) => entry.paragraph);

  // 匹配期间书可能已被别的流程更新：在最新的卷章结构上替换这一章的正文
  const latest = getLibraryBook(bookId);
  if (!latest) return { ok: false, code: 'BOOK_NOT_FOUND' };
  if (!findChapterInBook(latest, chapterId)) return { ok: false, code: 'CHAPTER_NOT_FOUND' };
  const volumes = ChapterService.updateChapter(latest, chapterId, { content: paragraphs });
  await useBooksStore().updateBook(bookId, { volumes, lastEdited: new Date() });
  const saved = volumes.flatMap((volume) => volume.chapters ?? []).find((c) => c.id === chapterId);
  return { ok: true, paragraphs: saved?.content ?? paragraphs, volumes };
}
