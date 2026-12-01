import type { AppLocale } from 'src/models/locale';
import type { Chapter, Novel, Volume } from 'src/models/novel';
import {
  collectBookProgress,
  listChapterRefs,
  summarizeChaptersProgress,
  type ChapterProgress,
  type ChapterProgressMap,
  type ChaptersProgressSummary,
} from 'src/services/agent-base/chapter-progress';
import { titleOriginal } from 'src/services/localization/title-edit';

/**
 * 章节翻译进度在外部 Agent 响应里的写法：get_book 的卷概览与章节条目、list_books 与
 * check_book_updates 的本地进度共用。怎么算进度在基底（agent-base/chapter-progress）。
 */

/** 一章的段落数与已译段落数（空段落不计） */
export function formatChapterStat(progress: ChapterProgress) {
  return { paragraph_count: progress.total, translated_count: progress.translated };
}

const formatChapterCounts = (summary: ChaptersProgressSummary) => ({
  translated_chapter_count: summary.translatedChapters,
  in_progress_chapter_count: summary.inProgressChapters,
  untranslated_chapter_count: summary.untranslatedChapters,
});

/** 一卷的翻译进度（get_book 的卷概览） */
export function summarizeVolumeProgress(volume: Volume, progress: ChapterProgressMap) {
  const summary = summarizeChaptersProgress(listChapterRefs([volume]), progress);
  const first = summary.firstUnfinished;
  return {
    ...formatChapterCounts(summary),
    first_untranslated_chapter: first
      ? { chapter_id: first.chapter.id, title_original: titleOriginal(first.chapter.title) }
      : null,
  };
}

/** 本地最新几章（有正文的）各译了多少 */
const LATEST_CHAPTER_COUNT = 2;

/**
 * 章节加入书库的时间（ISO 8601）：从站点导入的章节是站点上的发布日期，没有时是导入的时间。
 * 时间无效（旧数据）时返回 undefined。
 */
export function formatChapterCreatedAt(chapter: Chapter): string | undefined {
  const time = new Date(chapter.createdAt);
  return Number.isFinite(time.getTime()) ? time.toISOString() : undefined;
}

/**
 * 整本书的翻译进度，附带最新几章的已译段落数与加入时间：检查来源站点更新时一并给出，
 * 手动导入后还没译的章节不会因为站点上没有新章节而被漏掉。
 * trailing_unfinished_count 直接回答「末尾新增了几章还没译」，不用再对着最新两章去推断。
 */
export async function summarizeBookProgress(book: Novel, language: AppLocale) {
  const { progress, summary, latest } = await collectBookProgress(book, language, {
    latestCount: LATEST_CHAPTER_COUNT,
  });
  const first = summary.firstUnfinished;
  return {
    ...formatChapterCounts(summary),
    first_untranslated_chapter: first
      ? {
          chapter_id: first.chapter.id,
          volume_id: first.volumeId,
          title_original: titleOriginal(first.chapter.title),
        }
      : null,
    trailing_unfinished_count: summary.trailingUnfinished,
    latest_chapters: latest.map((ref) => {
      const createdAt = formatChapterCreatedAt(ref.chapter);
      return {
        chapter_id: ref.chapter.id,
        title_original: titleOriginal(ref.chapter.title),
        ...(createdAt ? { created_at: createdAt } : {}),
        ...formatChapterStat(progress.get(ref.chapter.id)!),
      };
    }),
  };
}
