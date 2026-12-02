import type { AppLocale } from 'src/models/locale';
import type { Chapter, Novel, Paragraph, Volume } from 'src/models/novel';
import { ChapterContentService } from 'src/services/chapter-content-service';
import { getLanguageTranslation } from 'src/services/localization/selection';
import { walkBookChapters } from 'src/utils/book-chapters';
import { isEmptyParagraph } from 'src/utils/text-utils';
import { scanChapters } from './paragraph-scan';

/**
 * 基底 · 章节翻译进度。「已译」只有这一个定义：空段落不计；目标语言下当前选用的译文
 * 非空才算已译。站内工具（get_chapter_info、get_previous_chapter / get_next_chapter）、
 * 外部 Agent（MCP）的工具（get_book、list_books、取块、提交、检查更新）与界面
 * （目录、书库、阅读页的完成度）都用它，同一章在哪里看到的数字都一样。
 */

/** 段落在目标语言下是否已译（当前选用的译文非空） */
export function isTranslatedForLanguage(paragraph: Paragraph, language: AppLocale): boolean {
  return Boolean(getLanguageTranslation(paragraph, language)?.translation.trim());
}

export interface ChapterProgress {
  /** 要翻译的段落数（空段落不计） */
  total: number;
  translated: number;
  remainingUntranslated: number;
  /** 第一个还没译的段落在整章段落（含空段落）里的下标；全部译完时为 null */
  firstUntranslatedIndex: number | null;
}

/** 一章的翻译进度 */
export function countChapterProgress(
  paragraphs: readonly Paragraph[],
  language: AppLocale,
): ChapterProgress {
  let total = 0;
  let translated = 0;
  let firstUntranslatedIndex: number | null = null;
  for (let i = 0; i < paragraphs.length; i++) {
    const paragraph = paragraphs[i]!;
    if (isEmptyParagraph(paragraph.text)) continue;
    total += 1;
    if (isTranslatedForLanguage(paragraph, language)) {
      translated += 1;
    } else {
      firstUntranslatedIndex ??= i;
    }
  }
  return { total, translated, remainingUntranslated: total - translated, firstUntranslatedIndex };
}

/** 各章的进度，按章节 ID 查 */
export type ChapterProgressMap = Map<string, ChapterProgress>;

/** 多章的翻译进度；正文不在内存里的章节分批从存储读取 */
export async function countChaptersProgress(
  chapters: readonly Chapter[],
  language: AppLocale,
): Promise<ChapterProgressMap> {
  const progress: ChapterProgressMap = new Map();
  for await (const { chapter, paragraphs } of scanChapters(chapters)) {
    progress.set(chapter.id, countChapterProgress(paragraphs, language));
  }
  return progress;
}

/**
 * 按章节 ID 从存储读正文来统计进度：不用内存里的正文（后台任务刚写入时它可能还没刷新）。
 * 存储里没有正文的章节按空章节算。界面的目录与书库用它。
 */
export async function countStoredChaptersProgress(
  chapterIds: readonly string[],
  language: AppLocale,
): Promise<ChapterProgressMap> {
  const progress: ChapterProgressMap = new Map();
  if (chapterIds.length === 0) return progress;
  const contents = await ChapterContentService.loadChapterContentsBatch([...chapterIds]);
  for (const id of chapterIds) {
    progress.set(id, countChapterProgress(contents.get(id) ?? [], language));
  }
  return progress;
}

/** 有正文且还没译完；没有正文的章节不算 */
export function isUnfinishedChapter(progress: ChapterProgress | undefined): boolean {
  return Boolean(progress && progress.total > 0 && progress.translated < progress.total);
}

export interface ChapterRef {
  chapter: Chapter;
  volumeId: string;
}

/** 按卷章顺序列出章节及其所在的卷 */
export function listChapterRefs(volumes: readonly Volume[]): ChapterRef[] {
  return Array.from(walkBookChapters({ volumes }), ({ chapter, volume }) => ({
    chapter,
    volumeId: volume.id,
  }));
}

export interface ChaptersProgressSummary {
  /** 已译完的章节数 */
  translatedChapters: number;
  /** 译了一部分的章节数 */
  inProgressChapters: number;
  /** 还没开始的章节数 */
  untranslatedChapters: number;
  /** 按顺序第一个没译完的章节 */
  firstUnfinished: ChapterRef | null;
  /** 末尾连着有多少章还没译完：追更时新增的章节通常都在这里 */
  trailingUnfinished: number;
}

/** 一组章节（一卷或整本书）的进度汇总；没有正文的章节不计入任何一类 */
export function summarizeChaptersProgress(
  refs: readonly ChapterRef[],
  progress: ChapterProgressMap,
): ChaptersProgressSummary {
  const summary: ChaptersProgressSummary = {
    translatedChapters: 0,
    inProgressChapters: 0,
    untranslatedChapters: 0,
    firstUnfinished: null,
    trailingUnfinished: 0,
  };
  for (const ref of refs) {
    const chapterProgress = progress.get(ref.chapter.id);
    if (!chapterProgress || chapterProgress.total === 0) continue;
    if (!isUnfinishedChapter(chapterProgress)) {
      summary.translatedChapters += 1;
      // 后面出现译完的章节，末尾连着没译完的章数重新算
      summary.trailingUnfinished = 0;
      continue;
    }
    if (chapterProgress.translated > 0) summary.inProgressChapters += 1;
    else summary.untranslatedChapters += 1;
    summary.firstUnfinished ??= ref;
    summary.trailingUnfinished += 1;
  }
  return summary;
}

export interface BookProgress {
  progress: ChapterProgressMap;
  summary: ChaptersProgressSummary;
  /** 最新的几章（有正文的），按卷章顺序 */
  latest: ChapterRef[];
}

/** 整本书的翻译进度，附带最新几章：只读本地数据 */
export async function collectBookProgress(
  book: Novel,
  language: AppLocale,
  options: { latestCount: number },
): Promise<BookProgress> {
  const refs = listChapterRefs(book.volumes ?? []);
  const progress = await countChaptersProgress(
    refs.map((ref) => ref.chapter),
    language,
  );
  const withText = refs.filter((ref) => (progress.get(ref.chapter.id)?.total ?? 0) > 0);
  return {
    progress,
    summary: summarizeChaptersProgress(refs, progress),
    latest: options.latestCount > 0 ? withText.slice(-options.latestCount) : [],
  };
}

export interface BookProgressSummary {
  /** 全书要翻译的段落数 */
  total: number;
  /** 全书已译的段落数 */
  translated: number;
  /** 按卷章顺序第一个没译完的章节；全部译完或没有正文时为 null */
  firstUnfinishedChapterId: string | null;
}

/** 整本书按段落算的进度，以及从哪一章接着译（界面的完成度与「继续」用） */
export function summarizeBookProgress(
  volumes: readonly Volume[],
  progress: ChapterProgressMap,
): BookProgressSummary {
  const refs = listChapterRefs(volumes);
  let total = 0;
  let translated = 0;
  for (const ref of refs) {
    const chapterProgress = progress.get(ref.chapter.id);
    total += chapterProgress?.total ?? 0;
    translated += chapterProgress?.translated ?? 0;
  }
  return {
    total,
    translated,
    firstUnfinishedChapterId:
      summarizeChaptersProgress(refs, progress).firstUnfinished?.chapter.id ?? null,
  };
}
