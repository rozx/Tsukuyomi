import type { MessageKey } from 'src/i18n/types';
import { translateText } from 'src/i18n/translate';
import { useSettingsStore } from 'src/stores/settings';
import { ref, computed, nextTick, watch } from 'vue';
import type { Ref } from 'vue';
import { useToastWithHistory } from 'src/composables/useToastHistory';
import { searchLoadedParagraphs } from 'src/services/agent-base/chapters/paragraph-search';
import {
  applyTranslationReplacements,
  planTranslationReplacements,
} from 'src/services/agent-base/translation/translation-replace';
import type { PlannedReplacement } from 'src/services/agent-base/translation/translation-replace';
import { useBooksStore } from 'src/stores/books';
import type { AppLocale } from 'src/models/locale';
import type { Chapter, Paragraph, Novel, Volume } from 'src/models/novel';
import type { ChapterScrollToIndex } from 'src/composables/book-details/useChapterVirtualizer';

/**
 * 若段落正在编辑态，把 DOM 里的 textarea 值同步为新文本，并触发 input 事件让 v-model 感知。
 * 替换单个段落 / 批量替换都要走这一步，避免用户看到的编辑内容与保存结果脱节。
 */
function syncParagraphEditTextarea(paragraphId: string, newText: string): void {
  const paragraphElement = document.getElementById(`paragraph-${paragraphId}`);
  if (!paragraphElement) return;
  const textarea = paragraphElement.querySelector<HTMLTextAreaElement>(
    '.paragraph-translation-edit textarea',
  );
  if (!textarea) return;
  textarea.value = newText;
  // 触发 input 事件以确保 Vue 的 v-model 更新
  textarea.dispatchEvent(new Event('input', { bubbles: true }));
}

/**
 * 界面的查找方式，作为选项交给基底：按字面子串、不区分大小写，可以查找空白。
 * 开启「显示层符号规范化」时，用户照着规范化后的写法输入，所以把同一标点的半角 / 全角
 * 等写法视为相同（英文译文不做规范化，仍严格按字面）。
 * 查找结果列表、替换与段落卡片上的标出都用这一份，三处不会各算各的。
 */
export function readerSearchMatchOptions(
  book: Pick<Novel, 'normalizeSymbolsOnDisplay' | 'targetLanguage'> | undefined,
) {
  return {
    caseSensitive: false,
    matchWhitespace: true,
    equivalentSymbols:
      (book?.normalizeSymbolsOnDisplay ?? false) && book?.targetLanguage !== 'en-US',
  };
}

export function useSearchReplace(
  book: Ref<Novel | undefined>,
  selectedChapter: Ref<Chapter | null>,
  selectedChapterParagraphs: Ref<Paragraph[]>,
  updateParagraphTranslation: (
    paragraphId: string,
    newTranslation: string,
  ) => Promise<void | boolean>,
  currentlyEditingParagraphId?: Ref<string | null>,
  saveState?: (description?: string) => void,
  updateSelectedChapterWithContent?: (updatedVolumes: Volume[]) => void,
  // 虚拟滚动下按索引滚动到匹配段落（视口外段落不在 DOM，不能用 getElementById）
  chapterScrollToIndex?: Ref<ChapterScrollToIndex | null>,
) {
  const toast = useToastWithHistory();
  const settings = useSettingsStore();
  const text = (key: MessageKey, values: Record<string, string | number> = {}) =>
    translateText(settings.uiLocale, key, values);

  // Search State
  const isSearchVisible = ref(false);
  const showReplace = ref(false);
  const searchQuery = ref('');
  const replaceQuery = ref('');
  const currentSearchMatchIndex = ref(-1);

  const targetLanguage = (): AppLocale => book.value?.targetLanguage ?? 'zh-CN';

  /**
   * 段落正在编辑时，从 DOM 中的 textarea 获取当前编辑内容（不应用任何显示层过滤器）。
   *
   * 重要：搜索/替换必须基于“原始翻译文本”（已保存的译文，或这里的编辑内容），否则会把
   * 显示层的缩进过滤/符号规范化结果写回数据库，导致原始缩进与标点永久丢失。
   */
  const getLiveTextareaValue = (paragraphId: string): string | undefined => {
    const paragraphElement = document.getElementById(`paragraph-${paragraphId}`);
    if (!paragraphElement) return undefined;
    // PrimeVue Textarea 组件会把 textarea 包装在内部
    const textarea = paragraphElement.querySelector<HTMLTextAreaElement>(
      '.paragraph-translation-edit textarea',
    );
    return textarea?.dataset.targetLanguage && textarea.dataset.targetLanguage !== targetLanguage()
      ? undefined
      : textarea?.value;
  };

  /** 正在编辑的段落里还没保存的文字：查找与替换都以它为准 */
  const liveTranslations = (): ReadonlyMap<string, string> => {
    const editingId = currentlyEditingParagraphId?.value;
    const live = editingId ? getLiveTextareaValue(editingId) : undefined;
    return new Map(editingId && live !== undefined ? [[editingId, live]] : []);
  };

  const matchOptions = () => readerSearchMatchOptions(book.value);

  // Search Matches：基底在已加载的段落里查找；这里只保留命中段落的序号与 ID
  const searchMatches = computed(() => {
    if (!searchQuery.value || !selectedChapterParagraphs.value) return [];
    return searchLoadedParagraphs(selectedChapterParagraphs.value, targetLanguage(), {
      match: { kind: 'keywords', keywords: [searchQuery.value], ...matchOptions() },
      searchIn: 'translation',
      translationOverrides: liveTranslations(),
    }).map(({ index, paragraph }) => ({ index, id: paragraph.id }));
  });

  /**
   * 由基底算出当前章节里要替换的段落（不写入）。替换基于原始译文而不是显示层格式化后的
   * 文字，只换掉命中的片段；章节不保留缩进（显示时隐藏行首缩进）时不去动行首的空白。
   */
  const planReplacements = async (
    chapter: Chapter,
    options: { paragraphIds?: readonly string[]; allowBlankResult?: boolean } = {},
  ): Promise<PlannedReplacement[]> => {
    const paragraphs = selectedChapterParagraphs.value;
    const plan = await planTranslationReplacements(
      [{ ...chapter, content: paragraphs }],
      targetLanguage(),
      {
        match: 'substring',
        ...matchOptions(),
        find: [searchQuery.value],
        replaceWith: replaceQuery.value,
        translationOverrides: liveTranslations(),
        keepLineIndents: !(chapter.preserveIndents ?? book.value?.preserveIndents ?? true),
        max: paragraphs.length,
        ...options,
      },
    );
    return plan.ok ? plan.planned : [];
  };

  // Actions
  const scrollToMatch = (id: string) => {
    // 虚拟化下优先按索引滚动入视（视口外段落不在 DOM）
    const index = selectedChapterParagraphs.value.findIndex((p) => p.id === id);
    const fn = chapterScrollToIndex?.value;
    if (fn && index >= 0) {
      fn(index, { align: 'center' });
      return;
    }
    const el = document.getElementById(`paragraph-${id}`);
    if (el) {
      el.scrollIntoView({ behavior: 'smooth', block: 'center' });
    }
  };

  const toggleSearch = () => {
    isSearchVisible.value = !isSearchVisible.value;
  };

  watch(isSearchVisible, (newValue) => {
    if (!newValue) {
      searchQuery.value = '';
      replaceQuery.value = '';
      showReplace.value = false;
      currentSearchMatchIndex.value = -1;
    } else {
      void nextTick(() => {
        const input = document.querySelector('.search-toolbar input') as HTMLInputElement;
        if (input) input.focus();
      });
    }
  });

  const nextMatch = () => {
    if (!searchMatches.value.length) return;
    currentSearchMatchIndex.value =
      (currentSearchMatchIndex.value + 1) % searchMatches.value.length;
    const match = searchMatches.value[currentSearchMatchIndex.value];
    if (match) scrollToMatch(match.id);
  };

  const prevMatch = () => {
    if (!searchMatches.value.length) return;
    currentSearchMatchIndex.value =
      (currentSearchMatchIndex.value - 1 + searchMatches.value.length) % searchMatches.value.length;
    const match = searchMatches.value[currentSearchMatchIndex.value];
    if (match) scrollToMatch(match.id);
  };

  const replaceCurrent = async () => {
    const match = searchMatches.value[currentSearchMatchIndex.value];
    const chapter = selectedChapter.value;
    if (!match || !chapter) return;

    // 单段替换可以把整段译文清空（与直接编辑段落一致）
    const [replacement] = await planReplacements(chapter, {
      paragraphIds: [match.id],
      allowBlankResult: true,
    });
    if (!replacement) return;

    // 如果段落正在编辑，需要先更新 DOM 中的 textarea，然后再保存
    if (currentlyEditingParagraphId?.value === match.id) {
      syncParagraphEditTextarea(match.id, replacement.after);
    }

    try {
      const saved = await updateParagraphTranslation(match.id, replacement.after);
      if (saved !== false)
        toast.add({ severity: 'success', summary: text('translationUi.replaced'), life: 3000 });
    } catch (error) {
      console.error('Failed to replace paragraph translation:', error);
      toast.add({
        severity: 'error',
        summary: text('translationUi.replaceFailed'),
        detail: text('translationUi.cannotSaveChanges'),
        life: 3000,
      });
    }
  };

  /** 由基底就地改写各段选用的版本，再把书库与打开着的章节换成写入后的正文 */
  const writeReplacements = async (
    bookValue: Novel,
    chapter: Chapter,
    planned: readonly PlannedReplacement[],
  ): Promise<boolean> => {
    const language = bookValue.targetLanguage ?? 'zh-CN';
    try {
      await applyTranslationReplacements(bookValue.id, language, planned, {
        mode: 'overwrite',
        expectedBookLanguage: language,
      });
      const booksStore = useBooksStore();
      await booksStore.refreshBookFromStorage(bookValue.id, chapter.id);
      if (book.value?.id === bookValue.id && selectedChapter.value?.id === chapter.id)
        updateSelectedChapterWithContent?.(booksStore.getBookById(bookValue.id)?.volumes ?? []);
      return true;
    } catch (error) {
      console.error('Failed to replace all:', error);
      toast.add({
        severity: 'error',
        summary: text('translationUi.replaceAllFailed'),
        detail: text('translationUi.cannotSaveChanges'),
        life: 3000,
      });
      return false;
    }
  };

  const replaceAll = async () => {
    if (!searchMatches.value.length) return;
    const chapter = selectedChapter.value;
    const bookValue = book.value;
    if (!chapter || !bookValue) return;

    saveState?.(text('translationUi.bulkReplace'));

    const planned = await planReplacements(chapter);
    if (planned.length === 0) return;
    if (!(await writeReplacements(bookValue, chapter, planned))) return;

    // 被替换的段落若正在编辑：把编辑框同步为新文字并退出编辑
    for (const { paragraph, after } of planned) {
      if (currentlyEditingParagraphId?.value !== paragraph.id) continue;
      syncParagraphEditTextarea(paragraph.id, after);
      currentlyEditingParagraphId.value = null;
    }
    toast.add({
      severity: 'success',
      summary: text('translationUi.replacedCount', { count: planned.length }),
      life: 3000,
    });
  };

  // Watchers
  watch(searchQuery, () => {
    currentSearchMatchIndex.value = -1;
    if (searchMatches.value.length > 0) {
      currentSearchMatchIndex.value = 0;
      const match = searchMatches.value[0];
      if (match) scrollToMatch(match.id);
    }
  });

  return {
    isSearchVisible,
    showReplace,
    searchQuery,
    replaceQuery,
    searchMatches,
    currentSearchMatchIndex,
    toggleSearch,
    nextMatch,
    prevMatch,
    replaceCurrent,
    replaceAll,
  };
}
