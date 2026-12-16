import { ref } from 'vue';
import type { Ref } from 'vue';
import { useToastWithHistory } from 'src/composables/useToastHistory';
import type { Volume, Chapter, Novel } from 'src/models/novel';
import {
  formatTitle,
  saveChapterDetails,
  undoTitleEdit,
  updateVolumeTitle,
  type ChapterDetailsChange,
} from 'src/services/agent-base/library/book-info';
import {
  addVolumeToBook,
  removeChapterFromBook,
  removeVolumeFromBook,
} from 'src/services/agent-base/chapters/chapters';
import { addChaptersToBook } from 'src/services/agent-base/library/library';
import { titleOriginal } from 'src/services/localization/title-edit';
import type { AppLocale } from 'src/models/locale';
import type { MessageKey } from 'src/i18n/types';
import { translateText } from 'src/i18n/translate';
import { useSettingsStore } from 'src/stores/settings';
import { getVolumeDisplayTitle, getChapterDisplayTitle } from 'src/utils';

export function useChapterManagement(
  book: Ref<Novel | undefined>,
  saveState?: (description?: string) => void,
) {
  const toast = useToastWithHistory();
  const settings = useSettingsStore();
  const text = (key: MessageKey, values: Record<string, string | number> = {}) =>
    translateText(settings.uiLocale, key, values);

  /** 基底没有完成操作时的说明：书、卷、章已经不在，或表单内容不合格 */
  const STRUCTURE_ISSUES: Record<string, MessageKey> = {
    BOOK_NOT_FOUND: 'readerUi.bookMissing',
    VOLUME_NOT_FOUND: 'readerUi.volumeMissing',
    CHAPTER_NOT_FOUND: 'readerUi.chapterMissing',
    TITLE_REQUIRED: 'readerUi.titleRequired',
    INVALID_CHAPTERS: 'readerUi.titleRequired',
    INVALID_WEB_URL: 'readerUi.chapterWebUrlInvalid',
  };
  const notifyStructureIssue = (code: string) =>
    toast.add({
      severity: 'error',
      summary: text('readerUi.structureChangeFailed'),
      detail: text(STRUCTURE_ISSUES[code] ?? 'readerUi.structureChangeFailed'),
      life: 3000,
    });

  // Add Volume/Chapter Dialog State
  const showAddVolumeDialog = ref(false);
  const showAddChapterDialog = ref(false);
  const newVolumeTitle = ref('');
  const newChapterTitle = ref('');
  const selectedVolumeId = ref<string | null>(null);

  // Edit Volume/Chapter Dialog State
  const showEditVolumeDialog = ref(false);
  const showEditChapterDialog = ref(false);
  const editingVolumeId = ref<string | null>(null);
  const editingChapterId = ref<string | null>(null);
  const volumeLanguage = ref<AppLocale>('zh-CN');
  const chapterLanguage = ref<AppLocale>('zh-CN');
  const volumeOriginal = ref('');
  const chapterOriginal = ref('');
  /** 章节表单打开时四个附加字段的值：保存时只提交用户改过的 */
  let chapterBefore: Pick<
    Chapter,
    'translationInstructions' | 'polishInstructions' | 'proofreadingInstructions' | 'webUrl'
  > | null = null;
  const checkLanguage = (language: AppLocale) => {
    if (language === (book.value?.targetLanguage ?? 'zh-CN')) return true;
    toast.add({
      severity: 'warn',
      summary: translateText(settings.uiLocale, 'books.targetChanged'),
      detail: translateText(settings.uiLocale, 'books.reopenEditor'),
      life: 3000,
    });
    return false;
  };
  const editingVolumeTitle = ref('');
  const editingVolumeTranslation = ref('');
  const editingChapterTitle = ref('');
  const editingChapterTranslation = ref('');
  const editingChapterSourceVolumeId = ref<string | null>(null);
  const editingChapterTargetVolumeId = ref<string | null>(null);
  const editingChapterTranslationInstructions = ref('');
  const editingChapterPolishInstructions = ref('');
  const editingChapterProofreadingInstructions = ref('');
  const editingChapterWebUrl = ref('');
  const editingChapterLastUpdated = ref<Date | undefined>(undefined);
  const editingChapterLastEdited = ref<Date | undefined>(undefined);
  const editingChapterCreatedAt = ref<Date | undefined>(undefined);

  // Delete Confirm Dialog State
  const showDeleteVolumeConfirm = ref(false);
  const showDeleteChapterConfirm = ref(false);
  const deletingVolumeId = ref<string | null>(null);
  const deletingChapterId = ref<string | null>(null);
  const deletingVolumeTitle = ref('');
  const deletingChapterTitle = ref('');

  // Loading states for CRUD operations
  const isAddingVolume = ref(false);
  const isAddingChapter = ref(false);
  const isEditingVolume = ref(false);
  const isEditingChapter = ref(false);
  const isDeletingVolume = ref(false);
  const isDeletingChapter = ref(false);

  // --- Add Logic ---

  const handleAddVolume = async (title?: string) => {
    if (typeof title === 'string') {
      newVolumeTitle.value = title;
    }
    if (!book.value || !newVolumeTitle.value.trim() || isAddingVolume.value) {
      return;
    }

    isAddingVolume.value = true;
    try {
      const added = await addVolumeToBook(book.value.id, newVolumeTitle.value);
      if (!added.ok) {
        notifyStructureIssue(added.code);
        return;
      }

      toast.add({
        severity: 'success',
        summary: text('readerUi.added'),
        detail: text('readerUi.addedVolume', { name: titleOriginal(added.volume.title) }),
        life: 3000,
      });

      showAddVolumeDialog.value = false;
      newVolumeTitle.value = '';
    } finally {
      isAddingVolume.value = false;
    }
  };

  const handleAddChapter = async (data?: { title: string; volumeId: string }) => {
    if (data) {
      newChapterTitle.value = data.title;
      selectedVolumeId.value = data.volumeId;
    }
    if (
      !book.value ||
      !newChapterTitle.value.trim() ||
      !selectedVolumeId.value ||
      isAddingChapter.value
    ) {
      return;
    }

    isAddingChapter.value = true;
    try {
      // 与 Agent 加章节用同一个操作：新章节没有正文
      const added = await addChaptersToBook(book.value, {
        chapters: [{ title: newChapterTitle.value, text: '' }],
        volumeId: selectedVolumeId.value,
      });
      if (!added.ok) {
        notifyStructureIssue(added.reason);
        return;
      }

      toast.add({
        severity: 'success',
        summary: text('readerUi.added'),
        detail: text('readerUi.addedChapter', { name: titleOriginal(added.chapters[0]!.title) }),
        life: 3000,
      });

      showAddChapterDialog.value = false;
      newChapterTitle.value = '';
      selectedVolumeId.value = null;
    } finally {
      isAddingChapter.value = false;
    }
  };

  const openAddChapterDialog = () => {
    if (!book.value || !book.value.volumes || book.value.volumes.length === 0) {
      toast.add({
        severity: 'warn',
        summary: text('readerUi.cannotAddChapter'),
        detail: text('readerUi.addVolumeFirst'),
        life: 3000,
      });
      return;
    }
    showAddChapterDialog.value = true;
  };

  // --- Edit Logic ---

  const openEditVolumeDialog = (volume: Volume) => {
    editingVolumeId.value = volume.id;
    volumeLanguage.value = book.value?.targetLanguage ?? 'zh-CN';
    volumeOriginal.value = titleOriginal(volume.title);
    const titleFields = formatTitle(volume.title, volumeLanguage.value);
    editingVolumeTitle.value = titleFields.original;
    editingVolumeTranslation.value = titleFields.translation;
    showEditVolumeDialog.value = true;
  };

  const primeChapterDialogInstructions = (chapter: Chapter): void => {
    editingChapterTranslationInstructions.value = chapter.translationInstructions || '';
    editingChapterPolishInstructions.value = chapter.polishInstructions || '';
    editingChapterProofreadingInstructions.value = chapter.proofreadingInstructions || '';
    editingChapterWebUrl.value = chapter.webUrl || '';
    editingChapterLastUpdated.value = chapter.lastUpdated;
    editingChapterLastEdited.value = chapter.lastEdited;
    editingChapterCreatedAt.value = chapter.createdAt;
  };

  const openEditChapterDialog = (chapter: Chapter) => {
    if (!book.value) return;

    const sourceVolumeId =
      book.value.volumes?.find((volume) => volume.chapters?.some((c) => c.id === chapter.id))?.id ??
      null;
    chapterLanguage.value = book.value.targetLanguage ?? 'zh-CN';
    chapterOriginal.value = titleOriginal(chapter.title);
    chapterBefore = {
      translationInstructions: chapter.translationInstructions,
      polishInstructions: chapter.polishInstructions,
      proofreadingInstructions: chapter.proofreadingInstructions,
      webUrl: chapter.webUrl,
    };
    const titleFields = formatTitle(chapter.title, chapterLanguage.value);

    editingChapterId.value = chapter.id;
    editingChapterTitle.value = titleFields.original;
    editingChapterTranslation.value = titleFields.translation;
    editingChapterSourceVolumeId.value = sourceVolumeId;
    editingChapterTargetVolumeId.value = sourceVolumeId;
    primeChapterDialogInstructions(chapter);
    showEditChapterDialog.value = true;
  };

  const handleEditVolume = async (data?: { title: string; translation: string }) => {
    if (data) {
      editingVolumeTitle.value = data.title;
      editingVolumeTranslation.value = data.translation;
    }
    if (
      !book.value ||
      !editingVolumeId.value ||
      !editingVolumeTitle.value.trim() ||
      isEditingVolume.value
    ) {
      return;
    }

    isEditingVolume.value = true;
    try {
      const currentVolume = book.value.volumes?.find((v) => v.id === editingVolumeId.value);
      if (!currentVolume || !checkLanguage(volumeLanguage.value)) return;
      const bookId = book.value.id;
      const language = volumeLanguage.value;
      const saved = await updateVolumeTitle(
        bookId,
        currentVolume,
        language,
        { original: editingVolumeTitle.value, translation: editingVolumeTranslation.value },
        { expectedOriginal: volumeOriginal.value, expectedBookLanguage: language },
      );
      if (!saved.ok) {
        notifyStructureIssue(saved.reason);
        return;
      }
      toast.add({
        severity: 'success',
        summary: text('readerUi.updated'),
        detail: text('readerUi.volumeUpdated'),
        life: 3000,
        onRevert: () => undoTitleEdit(bookId, language, saved.undo),
      });

      showEditVolumeDialog.value = false;
      editingVolumeId.value = null;
      editingVolumeTitle.value = '';
      editingVolumeTranslation.value = '';
    } finally {
      isEditingVolume.value = false;
    }
  };

  const findChapterInAnyVolume = (chapterId: string): Chapter | null => {
    if (!book.value) return null;
    for (const volume of book.value.volumes || []) {
      const chapter = volume.chapters?.find((c) => c.id === chapterId);
      if (chapter) return chapter;
    }
    return null;
  };

  /**
   * 表单里用户改过的附加字段（来源网址与三类章节指令）：没改的不提交，
   * 免得用打开表单时的旧值盖掉这期间别处写入的内容。
   */
  const collectChangedChapterFields = (): Pick<ChapterDetailsChange, 'webUrl' | 'instructions'> => {
    const changed = (value: string, before: string | undefined) => value.trim() !== (before ?? '');
    const instructions: NonNullable<ChapterDetailsChange['instructions']> = {};
    if (
      changed(editingChapterTranslationInstructions.value, chapterBefore?.translationInstructions)
    ) {
      instructions.translation = editingChapterTranslationInstructions.value;
    }
    if (changed(editingChapterPolishInstructions.value, chapterBefore?.polishInstructions)) {
      instructions.polish = editingChapterPolishInstructions.value;
    }
    if (
      changed(editingChapterProofreadingInstructions.value, chapterBefore?.proofreadingInstructions)
    ) {
      instructions.proofreading = editingChapterProofreadingInstructions.value;
    }
    return {
      instructions,
      ...(changed(editingChapterWebUrl.value, chapterBefore?.webUrl)
        ? { webUrl: editingChapterWebUrl.value }
        : {}),
    };
  };

  const resetChapterEditDialog = (): void => {
    showEditChapterDialog.value = false;
    editingChapterId.value = null;
    editingChapterTitle.value = '';
    editingChapterTranslation.value = '';
    editingChapterSourceVolumeId.value = null;
    editingChapterTargetVolumeId.value = null;
    editingChapterTranslationInstructions.value = '';
    editingChapterPolishInstructions.value = '';
    editingChapterProofreadingInstructions.value = '';
    editingChapterWebUrl.value = '';
    editingChapterLastUpdated.value = undefined;
    editingChapterLastEdited.value = undefined;
    editingChapterCreatedAt.value = undefined;
  };

  const handleEditChapter = async (data?: {
    title: string;
    translation: string;
    targetVolumeId: string;
    webUrl?: string | undefined;
    translationInstructions?: string;
    polishInstructions?: string;
    proofreadingInstructions?: string;
  }) => {
    if (data) {
      editingChapterTitle.value = data.title;
      editingChapterTranslation.value = data.translation;
      editingChapterTargetVolumeId.value = data.targetVolumeId;
      editingChapterWebUrl.value = data.webUrl || '';
      editingChapterTranslationInstructions.value = data.translationInstructions || '';
      editingChapterPolishInstructions.value = data.polishInstructions || '';
      editingChapterProofreadingInstructions.value = data.proofreadingInstructions || '';
    }
    if (
      !book.value ||
      !editingChapterId.value ||
      !editingChapterTitle.value.trim() ||
      !editingChapterTargetVolumeId.value ||
      isEditingChapter.value
    ) {
      return;
    }

    isEditingChapter.value = true;
    const bookValue = book.value;
    try {
      const currentChapter = findChapterInAnyVolume(editingChapterId.value);
      if (!currentChapter || !checkLanguage(chapterLanguage.value)) return;
      const language = chapterLanguage.value;
      const saved = await saveChapterDetails(
        bookValue.id,
        currentChapter,
        language,
        {
          original: editingChapterTitle.value,
          translation: editingChapterTranslation.value,
          ...collectChangedChapterFields(),
          targetVolumeId: editingChapterTargetVolumeId.value,
        },
        { expectedOriginal: chapterOriginal.value, expectedBookLanguage: language },
      );
      if (!saved.ok) {
        notifyStructureIssue(saved.reason);
        return;
      }
      toast.add({
        severity: 'success',
        summary: text('readerUi.updated'),
        detail: text(saved.moved ? 'readerUi.chapterMoved' : 'readerUi.chapterUpdated'),
        life: 3000,
        onRevert: () => undoTitleEdit(bookValue.id, language, saved.undo),
      });
      resetChapterEditDialog();
    } finally {
      isEditingChapter.value = false;
    }
  };

  // --- Delete Logic ---

  const openDeleteVolumeConfirm = (volume: Volume) => {
    deletingVolumeId.value = volume.id;
    deletingVolumeTitle.value = getVolumeDisplayTitle(volume, book.value);
    showDeleteVolumeConfirm.value = true;
  };

  const openDeleteChapterConfirm = (chapter: Chapter) => {
    deletingChapterId.value = chapter.id;
    deletingChapterTitle.value = getChapterDisplayTitle(chapter, book.value);
    showDeleteChapterConfirm.value = true;
  };

  const handleDeleteVolume = async () => {
    if (!book.value || !deletingVolumeId.value || isDeletingVolume.value) {
      return;
    }

    isDeletingVolume.value = true;
    try {
      const removed = await removeVolumeFromBook(book.value.id, deletingVolumeId.value);
      if (removed.ok)
        toast.add({
          severity: 'success',
          summary: text('readerUi.deleted'),
          detail: text('readerUi.deletedVolume', { name: deletingVolumeTitle.value }),
          life: 3000,
        });
      // 卷已经不在了：同样关掉确认框
      else notifyStructureIssue(removed.code);

      showDeleteVolumeConfirm.value = false;
      deletingVolumeId.value = null;
      deletingVolumeTitle.value = '';
    } finally {
      isDeletingVolume.value = false;
    }
  };

  const handleDeleteChapter = async () => {
    if (!book.value || !deletingChapterId.value || isDeletingChapter.value) {
      return;
    }

    isDeletingChapter.value = true;
    try {
      const removed = await removeChapterFromBook(book.value.id, deletingChapterId.value);
      if (removed.ok)
        toast.add({
          severity: 'success',
          summary: text('readerUi.deleted'),
          detail: text('readerUi.deletedChapter', { name: deletingChapterTitle.value }),
          life: 3000,
        });
      // 章节已经不在了：同样关掉确认框
      else notifyStructureIssue(removed.code);

      showDeleteChapterConfirm.value = false;
      deletingChapterId.value = null;
      deletingChapterTitle.value = '';
    } finally {
      isDeletingChapter.value = false;
    }
  };

  return {
    // Add
    showAddVolumeDialog,
    showAddChapterDialog,
    newVolumeTitle,
    newChapterTitle,
    selectedVolumeId,
    handleAddVolume,
    handleAddChapter,
    openAddChapterDialog,

    // Edit
    showEditVolumeDialog,
    showEditChapterDialog,
    editingVolumeId,
    editingChapterId,
    editingVolumeTitle,
    editingVolumeTranslation,
    editingChapterTitle,
    editingChapterTranslation,
    editingChapterSourceVolumeId,
    editingChapterTargetVolumeId,
    editingChapterTranslationInstructions,
    editingChapterPolishInstructions,
    editingChapterProofreadingInstructions,
    editingChapterWebUrl,
    editingChapterLastUpdated,
    editingChapterLastEdited,
    editingChapterCreatedAt,
    openEditVolumeDialog,
    openEditChapterDialog,
    handleEditVolume,
    handleEditChapter,

    // Delete
    showDeleteVolumeConfirm,
    showDeleteChapterConfirm,
    deletingVolumeId,
    deletingChapterId,
    deletingVolumeTitle,
    deletingChapterTitle,
    openDeleteVolumeConfirm,
    openDeleteChapterConfirm,
    handleDeleteVolume,
    handleDeleteChapter,
    // Loading states
    isAddingVolume,
    isAddingChapter,
    isEditingVolume,
    isEditingChapter,
    isDeletingVolume,
    isDeletingChapter,
  };
}
