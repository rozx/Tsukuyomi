import type { MessageKey } from 'src/i18n/types';
import { localizedErrorMessage, localizedErrorCode } from 'src/utils/localized-error';
import { translateText } from 'src/i18n/translate';
import { useSettingsStore } from 'src/stores/settings';
import { ref, type Ref } from 'vue';
import { useToastWithHistory } from 'src/composables/useToastHistory';
import { getLanguageTranslation } from 'src/services/localization/selection';
import {
  selectTranslationVersion,
  updateTranslationVersion,
  type TranslationVersionFailure,
} from 'src/services/agent-base/translation/translation-versions';
import type { Chapter, Novel, Paragraph, Volume } from 'src/models/novel';

export function useParagraphTranslation(
  book: Ref<Novel | undefined>,
  selectedChapterWithContent: Ref<Chapter | null>,
  saveState?: (description?: string) => void,
) {
  const currentlyEditingParagraphId = ref<string | null>(null);
  const settings = useSettingsStore();
  const toast = useToastWithHistory();
  const text = (key: MessageKey, values: Record<string, string | number> = {}) =>
    translateText(settings.uiLocale, key, values);

  /**
   * 经由基底修改译文版本（与 Agent 的 update_translation / select_translation 是同一个操作）：
   * 在最新数据库正文上修改指定语言，不回存已打开的整章快照；成功后换上写入之后的正文。
   */
  const persistEdit = async (
    bookId: string,
    chapter: Chapter,
    write: () => Promise<{ ok: true; paragraphs: Paragraph[] } | TranslationVersionFailure>,
  ) => {
    try {
      const saved = await write();
      if (!saved.ok) {
        // 段落或版本已经不在（别处改过）：没有写入
        toast.add({
          severity: 'error',
          summary: text('translationUi.saveFailed'),
          detail: text('translationUi.cannotSaveTranslation'),
          life: 3000,
        });
        return false;
      }
      if (book.value?.id === bookId && selectedChapterWithContent.value?.id === chapter.id) {
        selectedChapterWithContent.value = {
          ...selectedChapterWithContent.value,
          content: saved.paragraphs,
          lastEdited: new Date(),
        };
      }
      return true;
    } catch (error) {
      toast.add({
        severity: 'error',
        summary: text('translationUi.saveFailed'),
        detail:
          localizedErrorCode(error, error instanceof Error ? error.message : '') ===
          'BOOK_TARGET_LANGUAGE_CHANGED'
            ? text('translationUi.targetChanged')
            : localizedErrorMessage(
                error,
                settings.uiLocale,
                'translationUi.cannotSaveTranslation',
              ),
        life: 3000,
      });
      return false;
    }
  };

  /**
   * 更新 selectedChapterWithContent 以反映保存的更改
   * @param updatedVolumes 更新后的卷数组
   */
  const updateSelectedChapterWithContent = (updatedVolumes: Volume[] | undefined) => {
    if (!updatedVolumes || !selectedChapterWithContent.value) return;

    const updatedChapter = updatedVolumes
      .flatMap((v) => v.chapters || [])
      .find((c) => c.id === selectedChapterWithContent.value?.id);

    if (updatedChapter && updatedChapter.content !== undefined) {
      // 更新 selectedChapterWithContent，保留现有的 title 和 content（避免覆盖并发更新的标题）
      // 注意：只更新 content 和 lastEdited，保留现有的 title（可能已被 updateTitleTranslation 更新）
      // 以及所有其他元数据字段（webUrl、originalContent、指令字段等）
      selectedChapterWithContent.value = {
        ...selectedChapterWithContent.value,
        // 只更新 content 和 lastEdited，不展开整个 updatedChapter 以避免覆盖元数据
        // 如果 updatedChapter 有 content（包括 null），使用它；否则保留现有的 content
        content:
          updatedChapter.content !== undefined
            ? updatedChapter.content
            : selectedChapterWithContent.value.content,
        // 使用最新的 lastEdited 时间戳
        lastEdited: updatedChapter.lastEdited ?? selectedChapterWithContent.value.lastEdited,
      };
    }
  };

  const resolveParagraphContext = (paragraphId: string) => {
    const chapter = selectedChapterWithContent.value;
    const language = book.value?.targetLanguage ?? 'zh-CN';
    const paragraph = chapter?.content?.find((value) => value.id === paragraphId);
    if (!book.value || !chapter || !paragraph) return undefined;
    return {
      bookId: book.value.id,
      chapter,
      language,
      paragraph,
      // 用户看到的是这一章的这段原文、书的目标语言是这个：写入时不是这样就拒绝
      guard: {
        chapterId: chapter.id,
        expectedOriginalText: paragraph.text,
        expectedBookLanguage: language,
      },
    };
  };

  // 更新当前目标语言选用的版本。
  const updateParagraphTranslation = async (paragraphId: string, newTranslation: string) => {
    const context = resolveParagraphContext(paragraphId);
    if (!context) return false;
    const { bookId, chapter, language, paragraph, guard } = context;
    const selected = getLanguageTranslation(paragraph, language);
    if (!selected) return false;
    saveState?.(text('translationUi.updateParagraph'));
    const saved = await persistEdit(bookId, chapter, () =>
      updateTranslationVersion(
        bookId,
        language,
        { paragraphId, translationId: selected.id, text: newTranslation },
        guard,
      ),
    );
    if (saved) currentlyEditingParagraphId.value = null;
    return saved;
  };

  const selectParagraphTranslation = async (paragraphId: string, translationId: string) => {
    const context = resolveParagraphContext(paragraphId);
    if (!context) return;
    const { bookId, chapter, language, guard } = context;
    saveState?.(text('translationUi.selectParagraph'));
    if (
      await persistEdit(bookId, chapter, () =>
        selectTranslationVersion(bookId, language, { paragraphId, translationId }, guard),
      )
    )
      toast.add({
        severity: 'success',
        summary: text('translationUi.translationSelected'),
        detail: text('translationUi.translationSelectedHint'),
        life: 2000,
      });
  };

  return {
    currentlyEditingParagraphId,
    updateParagraphTranslation,
    selectParagraphTranslation,
    updateSelectedChapterWithContent,
  };
}
