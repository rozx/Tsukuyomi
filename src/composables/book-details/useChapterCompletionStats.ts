import { reactive, ref, watch, type Ref } from 'vue';
import type { Novel, Paragraph } from 'src/models/novel';
import type { AppLocale } from 'src/models/locale';
import {
  countChapterProgress,
  countStoredChaptersProgress,
} from 'src/services/agent-base/chapters/chapter-progress';
import { useTaskQueueStore } from 'src/stores/task-queue';

type Loader = (chapterIds: string[]) => Promise<Map<string, Paragraph[] | undefined>>;

/**
 * 多选模式下章节的翻译完成度（按书籍目标语言）。
 *
 * 章节元数据没有翻译统计：优先使用书籍详情页打开时已算好的整书进度，缺失的章节按需读取正文计算。
 * 任务队列写入某章后该章强制重算。「已译」用基底的定义（chapter-progress）。
 */
export function createChapterCompletionStats(
  book: Ref<Novel | undefined>,
  options: {
    load?: Loader;
    /** 书籍详情页已算好的整书进度；有就直接用，不再读取正文 */
    seed?: () => Map<string, { translated: number; total: number }> | undefined;
  } = {},
) {
  /** 各章的进度：默认由基底从存储读正文统计；测试可以换成自己的正文来源 */
  const count = async (chapterIds: string[], language: AppLocale) => {
    if (!options.load) return countStoredChaptersProgress(chapterIds, language);
    const contents = await options.load(chapterIds);
    return new Map(
      chapterIds.map((id) => [id, countChapterProgress(contents.get(id) ?? [], language)]),
    );
  };
  const stats = reactive(new Map<string, { translated: number; total: number }>());
  const loading = ref(false);

  const reset = () => stats.clear();
  watch(
    () => [book.value?.id, book.value?.targetLanguage],
    () => reset(),
  );

  /** 自己算过的优先（写入后会重算），否则用页面已算好的进度 */
  const lookup = (chapterId: string) => stats.get(chapterId) ?? options.seed?.()?.get(chapterId);

  /** 读取正文并（重新）计算指定章节 */
  const refresh = async (chapterIds: string[]) => {
    if (chapterIds.length === 0) return;
    loading.value = true;
    try {
      const progress = await count(chapterIds, book.value?.targetLanguage ?? 'zh-CN');
      for (const id of chapterIds) {
        const { translated = 0, total = 0 } = progress.get(id) ?? {};
        stats.set(id, { translated, total });
      }
    } finally {
      loading.value = false;
    }
  };

  /** 计算尚未缓存的章节 */
  const ensure = (chapterIds: string[]) => refresh(chapterIds.filter((id) => !lookup(id)));

  /** 百分比（四舍五入，只用于显示，与普通目录的完成度标签一致）；尚未计算返回 null */
  const percent = (chapterId: string): number | null => {
    const value = lookup(chapterId);
    if (!value) return null;
    if (value.total === 0) return 100;
    return Math.round((value.translated / value.total) * 100);
  };
  /** 按段落计数判断：200 段译了 199 段会显示 100%，但仍有未译段落，不算完成 */
  const isComplete = (chapterId: string) => {
    const value = lookup(chapterId);
    return value !== undefined && value.translated >= value.total;
  };
  const hasTranslation = (chapterId: string) => (lookup(chapterId)?.translated ?? 0) > 0;

  const queue = useTaskQueueStore();
  watch(
    () => queue.lastChapterWrite,
    (event) => {
      if (!event || event.bookId !== book.value?.id || !lookup(event.chapterId)) return;
      // 页面的整书进度可能已过时，强制按最新正文重算
      void refresh([event.chapterId]);
    },
  );

  /** 已译 / 总段数；尚未计算返回 undefined */
  const counts = (chapterId: string) => lookup(chapterId);

  return { loading, ensure, percent, isComplete, hasTranslation, counts, reset };
}

export type ChapterCompletionStats = ReturnType<typeof createChapterCompletionStats>;
