import { useMemoryReferences } from './useMemoryReferences';
import { areCharacterSettingsEqual, areTerminologiesEqual } from './stable-entities';
import { resolveTranslationModelLabel } from 'src/utils/translation-model-label';
import { getLanguageTranslation } from 'src/services/localization/selection';
import { restoreChapterTranslations } from 'src/services/agent-base/translation/translation-versions';
import {
  computed,
  ref,
  shallowRef,
  watch,
  watchEffect,
  nextTick,
  onUnmounted,
  onMounted,
  inject,
  provide,
  type ComponentPublicInstance,
  type ComputedRef,
  type Ref,
  type InjectionKey,
} from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { useBooksStore } from 'src/stores/books';
import { useSettingsStore } from 'src/stores/settings';
import { translateText } from 'src/i18n/translate';
import { localizedErrorMessage } from 'src/utils/localized-error';
import { useBookDetailsStore, type CatalogSortOrder } from 'src/stores/book-details';
import { sortCatalogVolumes } from 'src/components/novel/volumes-list-utils';
import { useCatalogScrollMemory } from 'src/composables/book-details/useCatalogScrollMemory';
import { useContextStore } from 'src/stores/context';
import { describeAppPage } from 'src/services/agent-base/app/app-context';
import { useUiStore } from 'src/stores/ui';
import { injectTaskCenterOptional } from 'src/composables/task-center/useTaskCenter';
import { CoverService } from 'src/services/cover-service';
import {
  deleteEntity,
  normalizeEntityPatch,
  writeEntity,
  type EntityKind,
  type EntityPatchInput,
  type EntityWriteIssue,
} from 'src/services/agent-base/worldbuilding/entities';
import {
  deleteMemory,
  getMemory,
  saveMemory,
} from 'src/services/agent-base/worldbuilding/memories';
import type { MessageKey } from 'src/i18n/types';
import { EmbeddingQueue } from 'src/services/embedding-queue';
import { EmbeddingService } from 'src/services/embedding-service';
import {
  formatWordCount,
  getNovelCharCountAsync,
  getTotalChapters,
  getChapterContentText,
  getVolumeDisplayTitle,
  getChapterDisplayTitle,
  findUniqueTermsInText,
  findUniqueCharactersInText,
  formatRelativeBookDate,
} from 'src/utils';
import { getSelectedParagraphTranslationText } from 'src/utils/translation-utils';
import { bookFormIssueKey, saveBookFormChanges } from 'src/composables/shared/useBookImportActions';
import { useToastWithHistory } from 'src/composables/useToastHistory';
import { toMillis } from 'src/utils/time-utils';
import type {
  Chapter,
  Novel,
  Volume,
  Terminology,
  CharacterSetting,
  Paragraph,
} from 'src/models/novel';
import { useSearchReplace } from 'src/composables/book-details/useSearchReplace';
import { useChapterManagement } from 'src/composables/book-details/useChapterManagement';
import {
  useActionInfoToast,
  countUniqueActions,
} from 'src/composables/book-details/useActionInfoToast';
import { useChapterExport } from 'src/composables/book-details/useChapterExport';
import { moveIssueKey, useChapterDragDrop } from 'src/composables/book-details/useChapterDragDrop';
import { saveBookTranslationSettings } from 'src/services/agent-base/library/book-info';
import {
  planInstructionsUpdate,
  saveInstructions,
} from 'src/services/agent-base/worldbuilding/special-instructions';
import {
  findChapterInBook,
  loadChapterWithContent,
} from 'src/services/agent-base/library/book-access';
import {
  isCloudSyncUnlocked,
  loadChapterWithCloudSync,
  shouldReloadChapterFromCloud,
  useCloudBookMemoryPreloader,
  useCloudChapterInvalidationWatcher,
} from 'src/composables/book-details/useCloudChapterLoader';
import { findAdjacentChapter, moveBookChapters } from 'src/services/agent-base/chapters/chapters';
import {
  countChapterProgress,
  countStoredChaptersProgress,
  summarizeBookProgress,
  type ChapterProgressMap,
} from 'src/services/agent-base/chapters/chapter-progress';
import { loadChapterContent } from 'src/utils/chapter-content-loader';
import { useParagraphTranslation } from 'src/composables/book-details/useParagraphTranslation';
import { useEditMode } from 'src/composables/book-details/useEditMode';
import { useParagraphNavigation } from 'src/composables/book-details/useParagraphNavigation';
import type { ChapterScrollToIndex } from 'src/composables/book-details/useChapterVirtualizer';
import { useKeyboardShortcuts } from 'src/composables/book-details/useKeyboardShortcuts';
import { useChapterTranslation } from 'src/composables/book-details/useChapterTranslation';
import { applyBookSnapshot } from './book-undo-snapshot';
import { MANUAL_ENTITY_WRITE } from './manual-entity-edits';
import { useUndoRedo } from 'src/composables/useUndoRedo';
import { useAIProcessingStore } from 'src/stores/ai-processing';
import { useAIModelsStore } from 'src/stores/ai-models';
import { hasChapterInstructionPayload } from './chapter-settings-update';
import type { ChapterSettingsFormData } from './chapter-settings-update';
import type { Memory } from 'src/models/memory';
import type { BookWorkspaceMode } from 'src/constants/responsive';
import type { MenuItem } from 'primevue/menuitem';
import type Popover from 'primevue/popover';
import {
  getChapterStatus as getChapterStatusPure,
  chapterStatusIcon as chapterStatusIconPure,
  chapterStatusColor as chapterStatusColorPure,
  chapterStatusTextColor as chapterStatusTextColorPure,
  chapterStatusLabel as chapterStatusLabelPure,
  chapterStatusPercent as chapterStatusPercentPure,
  countVolumeDoneChapters as countVolumeDoneChaptersPure,
  type ChapterStatus,
} from 'src/utils/chapter-status';
import { isPortrait } from 'src/utils/device-orientation';
import { createChapterBatch } from 'src/composables/book-details/useChapterBatch';
import { listBookChapters } from 'src/utils/book-chapters';
import { createCoalescedTask } from 'src/utils/coalesced-task';
import {
  buildBookNotesRoute,
  DEFAULT_BOOK_NOTES_TAB,
  isBookNotesTab,
  parseBookNotesTab,
  type BookNotesTab,
} from './book-notes-route';

/**
 * BookDetailsPage 业务逻辑 composable + provide/inject 辅助。
 *
 * BookDetailsPage 是最大、最复杂的 surface：约 2480 行脚本、~1000 行模板、
 * ~1440 行样式。为了满足"变体切换时状态必须保留"的约束，composable 在
 * **分派器**中调用一次，并通过 Vue provide/inject 把上下文注入给挂载的变体。
 * 变体调用 `injectBookDetailsPage()` 获取同一份状态与动作，不得重新声明。
 *
 * 大量底层业务逻辑已由 `composables/book-details/*` 细分 composable 承担
 * （useChapterManagement、useChapterTranslation、useParagraphNavigation 等），
 * 本 composable 负责把它们编排起来，并补上路由/导航/对话框/手机派生数据等黏合层。
 */
export type MobileActiveTab = 'chapters' | 'terms' | 'characters' | 'memory';
export type SettingMenu = 'notes' | 'translation' | 'update';

export type BookDetailsPageContext = ReturnType<typeof createBookDetailsPageContext>;

const BOOK_DETAILS_PAGE_KEY: InjectionKey<BookDetailsPageContext> = Symbol('book-details-page');

async function resolveChapterWithContent(
  updatedChapter: Chapter,
  previousChapter: Chapter,
): Promise<Chapter> {
  if (updatedChapter.content !== undefined && Array.isArray(updatedChapter.content)) {
    return updatedChapter;
  }
  try {
    return await loadChapterWithContent(updatedChapter);
  } catch (error) {
    console.error('Failed to reload chapter content after undo/redo:', error);
    return { ...previousChapter, ...updatedChapter };
  }
}

function hasChapterMetadataChanged(current: Chapter, updated: Chapter): boolean {
  return (
    current.title !== updated.title ||
    current.webUrl !== updated.webUrl ||
    toMillis(current.lastEdited) !== toMillis(updated.lastEdited) ||
    toMillis(current.createdAt) !== toMillis(updated.createdAt) ||
    current.originalContent !== updated.originalContent ||
    current.contentLoaded !== updated.contentLoaded ||
    current.translationInstructions !== updated.translationInstructions ||
    current.polishInstructions !== updated.polishInstructions ||
    current.proofreadingInstructions !== updated.proofreadingInstructions
  );
}

function detectExternalMetadataChange(current: Chapter, updated: Chapter): boolean {
  const currentMs = toMillis(current.lastEdited);
  const updatedMs = toMillis(updated.lastEdited);
  return (
    current.webUrl !== updated.webUrl ||
    current.originalContent !== updated.originalContent ||
    (updatedMs > currentMs && Math.abs(updatedMs - Date.now()) < 10000)
  );
}

function buildMergedSelectedChapter(
  current: Chapter,
  updated: Chapter,
  shouldUpdateMetadata: boolean,
  shouldUpdateContent: boolean,
): Chapter {
  return {
    ...current,
    ...(shouldUpdateMetadata ? updated : {}),
    content: shouldUpdateContent ? updated.content : (current.content ?? updated.content),
    contentLoaded: shouldUpdateContent ? true : (current.contentLoaded ?? updated.contentLoaded),
    lastEdited: shouldUpdateMetadata ? updated.lastEdited : current.lastEdited,
  };
}

async function syncSelectedChapterAfterUndoRedo(
  updatedBook: Novel,
  selectedChapterId: string | null,
  selectedChapterRef: Ref<Chapter | null>,
): Promise<void> {
  if (!selectedChapterId) return;
  const updatedChapter = findChapterInBook(updatedBook, selectedChapterId);
  if (!updatedChapter) {
    if (selectedChapterRef.value) selectedChapterRef.value = null;
    return;
  }
  if (!selectedChapterRef.value && updatedChapter.content === undefined) return;
  selectedChapterRef.value = await resolveChapterWithContent(
    updatedChapter,
    selectedChapterRef.value ?? updatedChapter,
  );
}

export function provideBookDetailsPage(): BookDetailsPageContext {
  const ctx = createBookDetailsPageContext();
  provide(BOOK_DETAILS_PAGE_KEY, ctx);
  return ctx;
}

export function injectBookDetailsPage(): BookDetailsPageContext {
  const ctx = inject(BOOK_DETAILS_PAGE_KEY);
  if (!ctx) {
    throw new Error(
      'injectBookDetailsPage() called outside a BookDetailsPage dispatcher — ensure the variant is mounted by BookDetailsPage.vue.',
    );
  }
  return ctx;
}

function createBookDetailsPageContext() {
  const settings = useSettingsStore();
  const route = useRoute();
  const router = useRouter();
  const booksStore = useBooksStore();
  const bookDetailsStore = useBookDetailsStore();
  // 提前从 localStorage 同步恢复目录展开/排序/滚动位置（内部幂等），
  // 避免 App.vue 异步迁移完成前渲染出折叠态或读取到默认 0。
  bookDetailsStore.loadState();
  const contextStore = useContextStore();
  const taskCenter = injectTaskCenterOptional();
  const uiStore = useUiStore();
  const aiProcessingStore = useAIProcessingStore();
  const aiModelsStore = useAIModelsStore();
  const toast = useToastWithHistory();

  const isPhone = computed(() => uiStore.deviceType === 'phone');
  const isTablet = computed(() => uiStore.deviceType === 'tablet');
  const isSmallScreen = computed(() => isPhone.value || isTablet.value);

  // 书籍编辑对话框状态
  const showBookDialog = ref(false);

  // 设置菜单状态与设定笔记当前页签
  const selectedSettingMenu = ref<SettingMenu | null>(null);
  const activeNotesTab = ref<BookNotesTab>(DEFAULT_BOOK_NOTES_TAB);

  // 平板端侧边栏可折叠——竖屏 17rem 宽度下，读者想要更多阅读空间时折叠目录。
  // 桌面 / 手机不走这个状态（桌面始终有侧栏，手机用 workspace mode 切换）。
  // 初始化时根据当前朝向决定默认：竖屏默认关闭（避免 overlay 挡住正文），
  // 横屏默认打开（list 参与 flex 布局，不影响阅读）。
  const isTabletSidebarOpen = ref(!isPortrait());
  const toggleTabletSidebar = () => {
    isTabletSidebarOpen.value = !isTabletSidebarOpen.value;
  };
  const closePortraitTabletSidebar = () => {
    if (isTablet.value && isPortrait()) {
      isTabletSidebarOpen.value = false;
    }
  };
  // 平板阅读器目录「管理模式」：开启后卷头/章节显示 ⋮ 操作按钮并禁用点击跳转，与批量多选互斥
  const isTabletCatalogManaging = ref(false);

  // 滚动容器引用
  const scrollableContentRef = ref<HTMLElement | null>(null);
  const chapterContentPanelRef = ref<HTMLElement | null>(null);

  // 章节虚拟滚动：ChapterContentPanel（桌面/平板）挂载后把其 scrollToParagraphIndex 注册进来，
  // 供键盘导航 / 搜索按索引滚动（虚拟化下视口外段落不在 DOM，不能用 element-based 滚动）。
  const chapterScrollToIndex = shallowRef<ChapterScrollToIndex | null>(null);
  const registerChapterScroller = (fn: ChapterScrollToIndex | null) => {
    chapterScrollToIndex.value = fn;
  };

  // 这两个 ref 由 composable 持有、经 provide/inject 跨变体共享，并非变体组件的顶层绑定。
  // Vue 3 的字符串模板 ref（ref="chapterContentPanelRef"）只会写进组件自身的 $refs，
  // 不会回填到 ctx 上的同名 ref —— 那样会让 scrollCurrentContentToTop() 永远拿到 null、形同空操作
  //（导致切换章节后不回到顶部）。必须用函数式 ref（:ref="setChapterContentPanelRef"）显式赋值。
  type TemplateRefEl = Element | ComponentPublicInstance | null;
  const setScrollableContentRef = (el: TemplateRefEl) => {
    scrollableContentRef.value = el instanceof HTMLElement ? el : null;
  };
  const setChapterContentPanelRef = (el: TemplateRefEl) => {
    chapterContentPanelRef.value = el instanceof HTMLElement ? el : null;
  };

  // 将当前内容滚动到顶部（优先使用章节内容面板，其次使用外层容器兜底）
  const scrollCurrentContentToTop = async () => {
    await nextTick();
    const container = chapterContentPanelRef.value ?? scrollableContentRef.value;
    if (container) {
      container.scrollTop = 0;
      container.focus({ preventScroll: true });
    }
  };

  // 从路由参数获取书籍 ID 与设置区
  const bookId = computed(() => route.params.id as string);
  const settingMenuFromRoute = computed<SettingMenu | null>(() => {
    const setting = route.params.setting;
    if (setting === 'notes' || setting === 'translation' || setting === 'update') {
      return setting;
    }
    return null;
  });
  const notesTabFromRoute = computed<BookNotesTab | null>(() =>
    settingMenuFromRoute.value === 'notes' ? parseBookNotesTab(route.query.tab) : null,
  );

  // 切换卷的展开/折叠状态
  const toggleVolumeById = (volumeId: string) => {
    if (!bookId.value) return;
    void bookDetailsStore.toggleVolume(bookId.value, volumeId);
  };

  const onToggleVolume = (...args: unknown[]) => {
    const volumeId = args[0];
    if (typeof volumeId !== 'string') return;
    toggleVolumeById(volumeId);
  };

  const isVolumeExpanded = (volumeId: string): boolean => {
    if (!bookId.value) return false;
    return bookDetailsStore.isVolumeExpanded(bookId.value, volumeId);
  };

  // 获取书籍信息
  const book = computed(() => {
    if (!bookId.value) return undefined;
    return booksStore.getBookById(bookId.value);
  });

  // 稳定化的术语/角色引用
  const EMPTY_TERMS: Terminology[] = [];
  const EMPTY_CHARS: CharacterSetting[] = [];
  const stableTerminologies = shallowRef<Terminology[]>(EMPTY_TERMS);
  const stableCharacterSettings = shallowRef<CharacterSetting[]>(EMPTY_CHARS);
  watchEffect(() => {
    const terms = book.value?.terminologies;
    const nextTerms = terms && terms.length > 0 ? terms : EMPTY_TERMS;
    if (!areTerminologiesEqual(stableTerminologies.value, nextTerms)) {
      stableTerminologies.value = nextTerms;
    }
    const chars = book.value?.characterSettings;
    const nextChars = chars && chars.length > 0 ? chars : EMPTY_CHARS;
    if (!areCharacterSettingsEqual(stableCharacterSettings.value, nextChars)) {
      stableCharacterSettings.value = nextChars;
    }
  });

  // ActionInfo Toast 处理
  const { handleActionInfoToast } = useActionInfoToast(book);

  // 撤销/重做功能 - 创建一个增强函数来获取包含当前已加载章节内容的书籍对象
  const getEnhancedBook = (): Novel | undefined => {
    if (!book.value) return undefined;

    if (
      selectedChapterWithContent.value?.content &&
      selectedChapterWithContent.value?.id &&
      book.value.volumes
    ) {
      return {
        ...book.value,
        volumes: book.value.volumes.map((volume) => {
          if (!volume.chapters) return volume;
          return {
            ...volume,
            chapters: volume.chapters.map((chapter) => {
              if (chapter.id === selectedChapterWithContent.value?.id) {
                return {
                  ...chapter,
                  content: selectedChapterWithContent.value.content,
                };
              }
              return chapter;
            }),
          };
        }),
      };
    }

    return book.value;
  };

  const {
    canUndo,
    canRedo,
    undoDescription,
    redoDescription,
    saveState,
    undo,
    redo,
    clearHistory,
  } = useUndoRedo(
    book,
    async (updatedBook, scope, operationId) => {
      if (!updatedBook) return;
      if (scope) {
        const current = await restoreChapterTranslations(
          updatedBook,
          scope.chapterId,
          scope.language,
        );
        if (current)
          await syncSelectedChapterAfterUndoRedo(
            current,
            selectedChapterId.value,
            selectedChapterWithContent,
          );
        return;
      }
      await applyBookSnapshot(booksStore, updatedBook, operationId);
      await syncSelectedChapterAfterUndoRedo(
        updatedBook,
        selectedChapterId.value,
        selectedChapterWithContent,
      );
    },
    getEnhancedBook,
  );

  const saveTranslationState = (description?: string) => {
    const chapterId = selectedChapterWithContent.value?.id;
    if (chapterId)
      saveState(description, {
        kind: 'translation',
        chapterId,
        language: book.value?.targetLanguage ?? 'zh-CN',
      });
  };

  // 监听书籍ID变化，切换书籍时清空历史记录并重置未显式指定的设定笔记页签
  watch(
    bookId,
    () => {
      clearHistory();
      if (settingMenuFromRoute.value !== 'notes') {
        activeNotesTab.value = DEFAULT_BOOK_NOTES_TAB;
      }
    },
    { immediate: false },
  );

  const {
    showAddVolumeDialog,
    showAddChapterDialog,
    handleAddVolume,
    handleAddChapter,
    openAddChapterDialog,
    showEditVolumeDialog,
    showEditChapterDialog,
    editingVolumeTitle,
    editingVolumeTranslation,
    editingChapterTitle,
    editingChapterTranslation,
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
    showDeleteVolumeConfirm,
    showDeleteChapterConfirm,
    deletingVolumeTitle,
    deletingChapterTitle,
    openDeleteVolumeConfirm,
    openDeleteChapterConfirm,
    handleDeleteVolume,
    handleDeleteChapter,
    isAddingVolume,
    isAddingChapter,
    isEditingVolume,
    isEditingChapter,
    isDeletingVolume,
    isDeletingChapter,
  } = useChapterManagement(book, saveState);

  const getCoverUrl = (b: Novel): string => CoverService.getCoverUrl(b, settings.uiLocale);

  // 页面加载状态
  const isPageLoading = ref(true);
  const isStatsCalculating = ref(false);

  const stats = ref<{ wordCount: number; chapterCount: number; volumeCount: number } | null>(null);
  let statsSnapshot: { bookId: string; structureKey: string } | null = null;
  let statsRequest = 0;
  let statsDisposed = false;
  onUnmounted(() => {
    statsDisposed = true;
    statsRequest++;
  });

  const buildBookStructureKey = (target: Novel): string =>
    (target.volumes ?? [])
      .map((volume) => `${volume.id}:${(volume.chapters ?? []).map((ch) => ch.id).join(',')}`)
      .join('|');

  const calculateStats = async () => {
    if (statsDisposed || !book.value) return;
    const currentBook = book.value;
    const structureKey = buildBookStructureKey(currentBook);
    const request = ++statsRequest;
    isStatsCalculating.value = true;
    try {
      await new Promise((resolve) => setTimeout(resolve, 0));
      if (request !== statsRequest) return;
      const wordCount = await getNovelCharCountAsync(currentBook);
      if (request !== statsRequest || book.value !== currentBook) return;
      stats.value = {
        wordCount,
        chapterCount: getTotalChapters(currentBook),
        volumeCount: currentBook.volumes?.length || 0,
      };
      statsSnapshot = { bookId: currentBook.id, structureKey };
    } catch (error) {
      if (request === statsRequest) {
        stats.value = null;
        statsSnapshot = null;
        console.error('Failed to calculate book stats:', error);
      }
    } finally {
      if (request === statsRequest) isStatsCalculating.value = false;
    }
  };

  watch(
    book,
    (newBook) => {
      if (newBook) {
        const structureKey = buildBookStructureKey(newBook);
        const refreshMeta = booksStore.lastRefreshMeta[newBook.id];
        const isTranslationOnly =
          refreshMeta?.reason === 'translation-only' && Boolean(refreshMeta.editedChapterId);
        const canSkipStats =
          isTranslationOnly &&
          stats.value !== null &&
          statsSnapshot?.bookId === newBook.id &&
          statsSnapshot.structureKey === structureKey;
        if (!canSkipStats) {
          void calculateStats();
        }
        if (isTranslationOnly && refreshMeta?.editedChapterId) {
          void updateChapterTranslationProgress(refreshMeta.editedChapterId);
        } else {
          void calculateTranslationProgress();
        }
      } else {
        statsRequest++;
        isStatsCalculating.value = false;
        stats.value = null;
        statsSnapshot = null;
        translationProgressState.value = null;
        progressSnapshot = null;
      }
    },
    { immediate: false },
  );

  const volumes = computed(() => {
    if (!book.value || !book.value.volumes || book.value.volumes.length === 0) {
      return [];
    }
    return book.value.volumes;
  });

  const catalogSortOrder = computed<CatalogSortOrder>(() => {
    if (!bookId.value) return 'asc';
    return bookDetailsStore.getCatalogSortOrder(bookId.value);
  });

  const isCatalogReversed = computed(() => catalogSortOrder.value === 'desc');

  const sortedVolumes = computed(() => sortCatalogVolumes(volumes.value, catalogSortOrder.value));

  let flushCatalogScroll: () => void = () => undefined;
  let resetCatalogScroll: (targetBookId?: string) => void = () => undefined;

  const toggleCatalogSortOrder = () => {
    if (!bookId.value) return;
    const next: CatalogSortOrder = isCatalogReversed.value ? 'asc' : 'desc';
    bookDetailsStore.setCatalogSortOrder(bookId.value, next);
    resetCatalogScroll(bookId.value);
  };

  const volumeOptions = computed(() => {
    return volumes.value.map((volume) => ({
      label: getVolumeDisplayTitle(volume, book.value),
      value: volume.id,
    }));
  });

  const workspaceMode = computed<BookWorkspaceMode>({
    get: () => uiStore.bookWorkspaceMode,
    set: (value: BookWorkspaceMode) => uiStore.setBookWorkspaceMode(value),
  });

  const isMovingChapter = ref(false);

  const activeTranslationTaskCount = computed(() => aiProcessingStore.activeTranslationTaskCount);

  const switchWorkspaceMode = (mode: BookWorkspaceMode) => {
    workspaceMode.value = mode;
    if (mode === 'content') {
      if (bookId.value && selectedSettingMenu.value) {
        void router.replace(`/books/${bookId.value}`);
      }
      selectedSettingMenu.value = null;
    } else if (mode === 'settings' && !selectedSettingMenu.value) {
      navigateToNotesSetting();
    }
  };

  const navigateToChapterInternal = (chapter: Chapter) => {
    if (!bookId.value) return;
    // 手机端进入阅读器前先刷写概览目录滚动位置，避免切换视图时丢失
    flushCatalogScroll();
    void bookDetailsStore.setSelectedChapter(bookId.value, chapter.id);
    if (selectedSettingMenu.value) {
      void router.replace(`/books/${bookId.value}`);
    }
    selectedSettingMenu.value = null;
    if (isSmallScreen.value) {
      workspaceMode.value = 'content';
    }
    closePortraitTabletSidebar();
    void scrollCurrentContentToTop();
  };

  const onNavigateToChapter = (...args: unknown[]) => {
    const chapter = args[0] as Chapter | undefined;
    if (!chapter) return;
    navigateToChapterInternal(chapter);
  };

  const onNavigateToChapterList = () => {
    if (isSmallScreen.value) {
      workspaceMode.value = 'catalog';
    }
    if (isTablet.value) {
      isTabletSidebarOpen.value = true;
    }
    if (bookId.value) {
      void bookDetailsStore.setSelectedChapter(bookId.value, null);
    }
  };

  const onEditVolume = (...args: unknown[]) => {
    const volume = args[0];
    if (!volume) return;
    openEditVolumeDialog(volume as Volume);
  };

  const onDeleteVolume = (...args: unknown[]) => {
    const volume = args[0];
    if (!volume) return;
    openDeleteVolumeConfirm(volume as Volume);
  };

  const onEditChapter = (...args: unknown[]) => {
    const chapter = args[0];
    if (!chapter) return;
    openEditChapterDialog(chapter as Chapter);
  };

  const onDeleteChapter = (...args: unknown[]) => {
    const chapter = args[0];
    if (!chapter) return;
    openDeleteChapterConfirm(chapter as Chapter);
  };

  const onDragStart = (...args: unknown[]) => {
    if (isCatalogReversed.value) return;
    const event = args[0] as DragEvent | undefined;
    const chapter = args[1] as Chapter | undefined;
    const volumeId = args[2] as string | undefined;
    const index = args[3] as number | undefined;
    if (!event || !chapter || !volumeId || typeof index !== 'number') return;
    handleDragStart(event, chapter, volumeId, index);
  };

  const onDragEnd = (...args: unknown[]) => {
    const event = args[0] as DragEvent | undefined;
    if (!event) return;
    handleDragEnd(event);
  };

  const onDragOver = (...args: unknown[]) => {
    const event = args[0] as DragEvent | undefined;
    const volumeId = args[1] as string | undefined;
    const index = args[2] as number | undefined;
    if (!event || !volumeId) return;
    handleDragOver(event, volumeId, index);
  };

  const onDrop = (...args: unknown[]) => {
    if (isCatalogReversed.value) return;
    const event = args[0] as DragEvent | undefined;
    const targetVolumeId = args[1] as string | undefined;
    const targetIndex = args[2] as number | undefined;
    if (!event || !targetVolumeId) return;
    void handleDrop(event, targetVolumeId, targetIndex);
  };

  const onDragLeave = (..._args: unknown[]) => {
    handleDragLeave();
  };

  type MoveChapterPayload = {
    chapter: Chapter;
    volumeId: string;
    index: number;
    direction: 'up' | 'down';
  };

  const resolveMoveTargetIndex = (
    bookValue: NonNullable<typeof book.value>,
    payload: MoveChapterPayload,
  ): number | null => {
    const targetIndex = payload.direction === 'up' ? payload.index - 1 : payload.index + 1;
    if (targetIndex < 0) return null;
    const targetVolume = bookValue.volumes?.find((volume) => volume.id === payload.volumeId);
    if (!targetVolume?.chapters) return null;
    if (targetIndex >= targetVolume.chapters.length) return null;
    return targetIndex;
  };

  const onMoveChapter = async (...args: unknown[]) => {
    if (isCatalogReversed.value) return;
    const payload = args[0] as MoveChapterPayload | undefined;
    if (!payload || !book.value || isMovingChapter.value) return;
    const targetIndex = resolveMoveTargetIndex(book.value, payload);
    if (targetIndex === null) return;

    isMovingChapter.value = true;
    try {
      // 撤销点只在确实要写入时记
      const moved = await moveBookChapters(
        book.value.id,
        { chapterIds: [payload.chapter.id], targetVolumeId: payload.volumeId, targetIndex },
        {
          beforeWrite: () =>
            saveState?.(translateText(settings.uiLocale, 'bookUi.details.touchSortState')),
        },
      );
      if (!moved.ok) {
        toast.add({
          severity: 'error',
          summary: translateText(settings.uiLocale, 'readerUi.structureChangeFailed'),
          detail: translateText(settings.uiLocale, moveIssueKey(moved.code)),
          life: 3000,
        });
      }
    } finally {
      isMovingChapter.value = false;
    }
  };

  const openBookDialog = () => {
    showBookDialog.value = true;
    if (bookId.value) {
      contextStore.setContext({
        currentBookId: bookId.value,
        currentChapterId: null,
        hoveredParagraphId: null,
        selectedParagraphId: null,
      });
    }
  };

  const navigateToNotesSetting = (tab?: BookNotesTab) => {
    const targetTab = isBookNotesTab(tab) ? tab : activeNotesTab.value;
    activeNotesTab.value = targetTab;
    if (bookId.value) {
      void router.replace(buildBookNotesRoute(bookId.value, targetTab));
    }
    selectedSettingMenu.value = 'notes';
    if (isSmallScreen.value) {
      workspaceMode.value = 'settings';
    }
    closePortraitTabletSidebar();
    if (bookId.value) {
      contextStore.setContext({
        currentBookId: bookId.value,
        currentChapterId: null,
        hoveredParagraphId: null,
        selectedParagraphId: null,
      });
    }
  };

  const selectNotesTab = (tab: BookNotesTab) => {
    navigateToNotesSetting(tab);
  };

  const navigateToTranslationSetting = () => {
    if (bookId.value) {
      void router.replace(`/books/${bookId.value}/settings/translation`);
    }
    selectedSettingMenu.value = 'translation';
    if (isSmallScreen.value) {
      workspaceMode.value = 'settings';
    }
    closePortraitTabletSidebar();
    if (bookId.value) {
      contextStore.setContext({
        currentBookId: bookId.value,
        currentChapterId: null,
        hoveredParagraphId: null,
        selectedParagraphId: null,
      });
    }
  };

  const navigateToUpdateSetting = () => {
    if (bookId.value) {
      void router.replace(`/books/${bookId.value}/settings/update`);
    }
    selectedSettingMenu.value = 'update';
    if (isSmallScreen.value) {
      workspaceMode.value = 'settings';
    }
    closePortraitTabletSidebar();
    if (bookId.value) {
      contextStore.setContext({
        currentBookId: bookId.value,
        currentChapterId: null,
        hoveredParagraphId: null,
        selectedParagraphId: null,
      });
    }
  };

  const selectedChapterId = computed(() => {
    if (!bookId.value) return null;
    return bookDetailsStore.getSelectedChapter(bookId.value);
  });

  watch(selectedChapterId, (newId, oldId) => {
    if (oldId && !newId) {
      void calculateTranslationProgress();
    }
  });

  const selectedChapterWithContent = ref<Chapter | null>(null);
  const isLoadingChapterContent = ref(false);

  const selectedChapter = computed(() => {
    if (!book.value || !selectedChapterId.value) return null;

    for (const volume of book.value.volumes || []) {
      if (volume.chapters) {
        const chapter = volume.chapters.find((ch) => ch.id === selectedChapterId.value);
        if (chapter) return chapter;
      }
    }
    return null;
  });

  const isCatalogReady = computed(() => Boolean(book.value) && !isPageLoading.value);
  const isMobileOverviewCatalogActive = computed(
    () => isPhone.value && !selectedChapter.value && selectedSettingMenu.value === null,
  );
  const {
    setCatalogScrollElement,
    flushPendingScroll: flushCatalogScrollImpl,
    resetScrollPosition: resetCatalogScrollImpl,
  } = useCatalogScrollMemory({
    bookId,
    isReady: isCatalogReady,
    isMobileOverviewCatalogActive,
    getSavedScrollTop: (id) => bookDetailsStore.getCatalogScrollTop(id),
    saveScrollTop: (id, top) => bookDetailsStore.setCatalogScrollTop(id, top),
  });
  flushCatalogScroll = flushCatalogScrollImpl;
  resetCatalogScroll = resetCatalogScrollImpl;

  const prevChapter = computed(() => {
    if (!book.value || !selectedChapterId.value) return null;
    return findAdjacentChapter(book.value, selectedChapterId.value, 'previous')?.chapter ?? null;
  });

  const nextChapter = computed(() => {
    if (!book.value || !selectedChapterId.value) return null;
    return findAdjacentChapter(book.value, selectedChapterId.value, 'next')?.chapter ?? null;
  });

  const translationProgressState = ref<{
    total: number;
    translated: number;
    firstIncompleteChapterId: string | null;
    byChapter: ChapterProgressMap;
  } | null>(null);
  let progressSnapshot: { bookId: string; targetLanguage: string; structureKey: string } | null =
    null;
  let fullProgressNeeded = true;
  const pendingIncrementalChapters = new Set<string>();

  // 章节列表批量启动（多选 + 确认对话框）；页面 dispatcher 负责 provide 给三个变体和对话框
  const chapterBatch = createChapterBatch(book, () => translationProgressState.value?.byChapter, {
    isVolumeExpanded,
  });

  const toggleTabletCatalogManage = () => {
    const next = !isTabletCatalogManaging.value;
    if (next && chapterBatch.selection.active.value) {
      chapterBatch.selection.exit();
    }
    isTabletCatalogManaging.value = next;
  };

  const enterTabletBatchSelection = () => {
    isTabletCatalogManaging.value = false;
    chapterBatch.selection.enter();
  };

  watch(bookId, () => {
    isTabletCatalogManaging.value = false;
  });

  // 任务队列每批落盘都会刷新书籍对象并触发重算；计算中再次请求时不能丢弃，
  // 否则最后一批写入后的进度会停在旧值。合并成一次补跑；单章纯译文写回时仅增量重算变更章。
  // 「已译」与「没译完的章节」用基底的定义，与 Agent 工具看到的数字一致。
  const translationProgressTask = createCoalescedTask(async () => {
    const currentBook = book.value;
    if (!currentBook) return;
    const volumes = currentBook.volumes ?? [];
    const targetLanguage = currentBook.targetLanguage ?? 'zh-CN';
    const structureKey = buildBookStructureKey(currentBook);
    const canIncrement =
      !fullProgressNeeded &&
      translationProgressState.value !== null &&
      progressSnapshot?.bookId === currentBook.id &&
      progressSnapshot.targetLanguage === targetLanguage &&
      progressSnapshot.structureKey === structureKey &&
      pendingIncrementalChapters.size > 0;

    if (canIncrement) {
      const chapterIds = [...pendingIncrementalChapters];
      pendingIncrementalChapters.clear();
      const byChapter: ChapterProgressMap = new Map(translationProgressState.value!.byChapter);
      for (const id of chapterIds) {
        const chapter = findChapterInBook(currentBook, id);
        const paragraphs = chapter?.content ?? (await loadChapterContent(id)) ?? [];
        byChapter.set(id, countChapterProgress(paragraphs, targetLanguage));
      }
      if (book.value?.id !== currentBook.id) return;
      const summary = summarizeBookProgress(volumes, byChapter);
      translationProgressState.value = {
        total: summary.total,
        translated: summary.translated,
        firstIncompleteChapterId: summary.firstUnfinishedChapterId,
        byChapter,
      };
      return;
    }

    fullProgressNeeded = false;
    pendingIncrementalChapters.clear();
    const byChapter = await countStoredChaptersProgress(
      listBookChapters(currentBook).map((chapter) => chapter.id),
      targetLanguage,
    );
    if (book.value?.id !== currentBook.id) return;
    const summary = summarizeBookProgress(volumes, byChapter);
    translationProgressState.value = {
      total: summary.total,
      translated: summary.translated,
      firstIncompleteChapterId: summary.firstUnfinishedChapterId,
      byChapter,
    };
    progressSnapshot = { bookId: currentBook.id, targetLanguage, structureKey };
  });

  function calculateTranslationProgress(): Promise<void> {
    fullProgressNeeded = true;
    return translationProgressTask.run();
  }

  function updateChapterTranslationProgress(chapterId: string): Promise<void> {
    pendingIncrementalChapters.add(chapterId);
    return translationProgressTask.run();
  }

  const firstChapterInBook = (bookValue: NonNullable<typeof book.value>): Chapter | null => {
    for (const vol of bookValue.volumes || []) {
      for (const ch of vol.chapters || []) return ch;
    }
    return null;
  };

  const continueReadingChapter = computed<Chapter | null>(() => {
    if (!book.value) return null;
    if (selectedChapterId.value) {
      const selected = findChapterInBook(book.value, selectedChapterId.value);
      if (selected) return selected;
    }
    const firstIncompleteId = translationProgressState.value?.firstIncompleteChapterId;
    if (firstIncompleteId) {
      const incomplete = findChapterInBook(book.value, firstIncompleteId);
      if (incomplete) return incomplete;
    }
    return firstChapterInBook(book.value);
  });

  const formatRelativeDate = (date: Date | string | number | null | undefined): string => {
    if (date === null || date === undefined) return '—';
    return formatRelativeBookDate(date as Date | string, settings.uiLocale);
  };

  const continueReadingOnPhone = () => {
    const chapter = continueReadingChapter.value;
    if (!chapter) return;
    navigateToChapterInternal(chapter);
  };

  const mobileActiveTab = computed<MobileActiveTab>(() => {
    if (selectedSettingMenu.value === 'notes') return activeNotesTab.value;
    return 'chapters';
  });

  const switchMobileTab = (tab: MobileActiveTab) => {
    if (tab === 'chapters') {
      selectedSettingMenu.value = null;
      if (bookId.value && route.params.setting) {
        void router.replace(`/books/${bookId.value}`);
      }
      onNavigateToChapterList();
      return;
    }
    navigateToNotesSetting(tab);
  };

  const mobileBookProgress = computed<number>(() => {
    const s = translationProgressState.value;
    if (!s || s.total === 0) return 0;
    return Math.round((s.translated / s.total) * 100);
  });

  const hasTranslationProgress = computed(() => translationProgressState.value !== null);

  const chapterStatus = (chapterId: string): ChapterStatus =>
    getChapterStatusPure(translationProgressState.value?.byChapter, chapterId);

  const chapterStatusPercent = (chapterId: string): number | null =>
    chapterStatusPercentPure(translationProgressState.value?.byChapter, chapterId);

  const volumeDoneCount = (volume: Volume): number =>
    countVolumeDoneChaptersPure(translationProgressState.value?.byChapter, volume.chapters);

  const chapterStatusIcon = (chapterId: string): string =>
    chapterStatusIconPure(
      getChapterStatusPure(translationProgressState.value?.byChapter, chapterId),
    );

  const chapterStatusColor = (chapterId: string): string =>
    chapterStatusColorPure(
      getChapterStatusPure(translationProgressState.value?.byChapter, chapterId),
    );

  const chapterStatusTextColor = (chapterId: string): string =>
    chapterStatusTextColorPure(
      getChapterStatusPure(translationProgressState.value?.byChapter, chapterId),
    );

  const chapterStatusLabel = (chapterId: string): string =>
    chapterStatusLabelPure(translationProgressState.value?.byChapter, chapterId);

  const mobileSelectedParagraphId = ref<string | null>(null);
  // 手机端"批量"按钮改为底部抽屉 picker；之前依赖 PrimeVue TieredMenu 的
  // popup-ref 在 `<script setup>` 变体里无法自动 bind（ref 只对顶层脚本变量生效，
  // ctx.mobileBatchMenuRef 永远是 null），所以直接换成受控 state。
  const showMobileBatchPicker = ref(false);

  const selectedChapterParagraphs = computed(() => {
    if (!selectedChapterWithContent.value || !selectedChapterWithContent.value.content) {
      return [];
    }
    return selectedChapterWithContent.value.content;
  });

  const getParagraphModelName = (paragraph: Paragraph): string | null => {
    const sel = getLanguageTranslation(paragraph, book.value?.targetLanguage ?? 'zh-CN');
    if (!sel) return null;
    return resolveTranslationModelLabel(sel.aiModelId, aiModelsStore.models, null);
  };

  const mobileReaderModelName = computed<string>(() => {
    const model = aiModelsStore.getModelForTask('translation', book.value);
    return model?.name ?? translateText(settings.uiLocale, 'readerUi.noModel');
  });

  const mobileReaderStats = computed(() =>
    countChapterProgress(selectedChapterParagraphs.value, book.value?.targetLanguage ?? 'zh-CN'),
  );

  // 段落翻译 composable
  const {
    currentlyEditingParagraphId,
    updateParagraphTranslation,
    selectParagraphTranslation,
    updateSelectedChapterWithContent,
  } = useParagraphTranslation(book, selectedChapterWithContent, saveTranslationState);

  // 编辑模式 composable
  const {
    editMode,
    isEditingOriginalText,
    originalTextEditValue,
    originalTextEditChapterId: _originalTextEditChapterId,
    chapterOriginalText: _chapterOriginalText,
    editModeOptions,
    startEditingOriginalText: _startEditingOriginalText,
    saveOriginalTextEdit,
    cancelOriginalTextEdit,
  } = useEditMode(
    book,
    selectedChapterWithContent,
    selectedChapterParagraphs,
    selectedChapterId,
    updateSelectedChapterWithContent,
    saveState,
  );

  // 导出 composable
  const { exportMenuRef, exportMenuItems, toggleExportMenu, exportChapter, copyAllTranslatedText } =
    useChapterExport(selectedChapter, selectedChapterParagraphs, book);
  void exportChapter; // 部分变体不直接调用

  // 拖拽 composable
  const {
    draggedChapter,
    dragOverVolumeId,
    dragOverIndex,
    handleDragStart,
    handleDragEnd,
    handleDragOver,
    handleDrop,
    handleDragLeave,
  } = useChapterDragDrop(book, saveState);

  // 段落导航 composable
  const {
    selectedParagraphIndex,
    paragraphCardRefs,
    isKeyboardSelected,
    isClickSelected,
    isKeyboardNavigating,
    isProgrammaticScrolling,
    lastKeyboardNavigationTime,
    resetNavigationTimeoutId,
    resetParagraphNavigation,
    getNonEmptyParagraphIndices,
    findNextNonEmptyParagraph,
    navigateToParagraph,
    handleParagraphClick,
    cancelCurrentEditing: _cancelCurrentEditing,
    handleParagraphEditStart,
    handleParagraphEditStop,
    startEditingSelectedParagraph,
    cleanup: cleanupParagraphNavigation,
  } = useParagraphNavigation(
    selectedChapterParagraphs,
    scrollableContentRef,
    currentlyEditingParagraphId,
    chapterScrollToIndex,
  );

  const resetToChapterListView = () => {
    selectedChapterWithContent.value = null;
    resetParagraphNavigation();
    void scrollCurrentContentToTop();
  };

  const expandChapterContentIfPresent = (chapter: Chapter): boolean => {
    if (chapter.content === undefined) return false;
    selectedChapterWithContent.value = chapter;
    resetParagraphNavigation();
    void scrollCurrentContentToTop();
    return true;
  };

  const loadChapterContentLazily = async (chapter: Chapter): Promise<void> => {
    isLoadingChapterContent.value = true;
    try {
      const chapterWithContent = await loadChapterWithCloudSync(bookId.value, chapter);
      selectedChapterWithContent.value = chapterWithContent;
    } catch (error) {
      console.error('Failed to load chapter content:', error);
      toast.add({
        severity: 'error',
        summary: translateText(settings.uiLocale, 'translationUi.loadFailed'),
        detail: translateText(settings.uiLocale, 'translationUi.cannotLoadChapter'),
        life: 3000,
      });
      selectedChapterWithContent.value = null;
    } finally {
      resetParagraphNavigation();
      void scrollCurrentContentToTop();
      isLoadingChapterContent.value = false;
    }
  };

  useCloudChapterInvalidationWatcher({
    bookId,
    selectedChapter,
    isEditingOriginalText,
    reloadChapter: loadChapterContentLazily,
  });

  // 选中章节 watcher — 懒加载内容
  watch(
    selectedChapterId,
    async (newChapterId, oldChapterId) => {
      if (oldChapterId !== null && newChapterId !== oldChapterId) {
        clearHistory();
      }

      if (!newChapterId || !selectedChapter.value) {
        resetToChapterListView();
        return;
      }

      if (isSmallScreen.value && !selectedSettingMenu.value && workspaceMode.value === 'catalog') {
        workspaceMode.value = 'content';
      }

      if (selectedChapter.value.content !== undefined) {
        const needsCloudReload =
          isCloudSyncUnlocked() &&
          (await shouldReloadChapterFromCloud(bookId.value, selectedChapter.value));
        if (!needsCloudReload && expandChapterContentIfPresent(selectedChapter.value)) return;
      }
      await loadChapterContentLazily(selectedChapter.value);
    },
    { immediate: true },
  );

  const currentChapterInBook = computed<Chapter | null>(() => {
    if (!book.value || !selectedChapterId.value) return null;
    for (const volume of book.value.volumes || []) {
      const chapter = volume.chapters?.find((ch) => ch.id === selectedChapterId.value);
      if (chapter) return chapter;
    }
    return null;
  });

  const clearSelectionOnChapterRemoval = () => {
    selectedChapterWithContent.value = null;
    if (bookId.value) {
      void bookDetailsStore.setSelectedChapter(bookId.value, null);
    }
  };

  const shouldApplyChapterMerge = (
    currentChapter: Chapter,
    updatedChapter: Chapter,
  ): { metadata: boolean; content: boolean } | null => {
    const isUserEditing = isEditingOriginalText.value;
    const hasMetadataChanged = hasChapterMetadataChanged(currentChapter, updatedChapter);
    const hasContentUpdate =
      Array.isArray(updatedChapter.content) && updatedChapter.content !== currentChapter.content;
    const hasExternalMetadataChange = detectExternalMetadataChange(currentChapter, updatedChapter);

    const shouldUpdateMetadata = !isUserEditing || hasExternalMetadataChange;
    const shouldUpdateContent = hasContentUpdate && !isUserEditing;

    if (!hasMetadataChanged && !shouldUpdateContent) return null;
    if (!shouldUpdateMetadata && !shouldUpdateContent) return null;
    return { metadata: shouldUpdateMetadata, content: shouldUpdateContent };
  };

  watch(currentChapterInBook, (updatedChapter, oldChapter) => {
    if (oldChapter === undefined) return;
    if (!selectedChapterId.value || !selectedChapterWithContent.value) return;

    if (!updatedChapter) {
      clearSelectionOnChapterRemoval();
      return;
    }
    if (updatedChapter === oldChapter) return;

    const currentChapter = selectedChapterWithContent.value;
    const decision = shouldApplyChapterMerge(currentChapter, updatedChapter);
    if (!decision) return;

    selectedChapterWithContent.value = buildMergedSelectedChapter(
      currentChapter,
      updatedChapter,
      decision.metadata,
      decision.content,
    );
  });

  const isBookDetailsRoute = (path: string): boolean => {
    const page = describeAppPage(path);
    return page.kind === 'book' || page.kind === 'book_settings';
  };

  watch(
    bookId,
    (newBookId) => {
      if (newBookId) {
        if (contextStore.currentBookId !== newBookId) {
          contextStore.setCurrentBook(newBookId);
        }
      } else if (!isBookDetailsRoute(route.path)) {
        contextStore.setCurrentBook(null);
      }
    },
    { immediate: true },
  );

  watch(
    selectedChapterId,
    (newChapterId) => {
      if (newChapterId && bookId.value) {
        contextStore.setCurrentChapter(newChapterId);
      } else {
        contextStore.setCurrentChapter(null);
      }
    },
    { immediate: true },
  );

  watch(
    () =>
      [
        bookId.value,
        selectedChapterId.value,
        selectedChapterWithContent.value,
        isLoadingChapterContent.value,
        bookDetailsStore.pendingParagraphTarget,
      ] as const,
    async ([currentBookId, currentChapterId, loadedChapter, isLoading, target]) => {
      if (!target || isLoading) return;
      if (target.bookId !== currentBookId || target.chapterId !== currentChapterId) return;
      // 章节加载失败（loadedChapter 为 null）时清除目标；旧章节内容尚未替换前继续等待
      if (!loadedChapter) {
        bookDetailsStore.clearPendingParagraphNavigation();
        return;
      }
      if (loadedChapter.id !== target.chapterId) return;

      const paragraphs = loadedChapter.content ?? [];
      const idx = paragraphs.findIndex((p) => p.id === target.paragraphId);
      bookDetailsStore.clearPendingParagraphNavigation();
      if (idx < 0) return;

      await nextTick();
      navigateToParagraph(idx, true, false);
    },
    { immediate: true },
  );

  watch(
    () => [selectedParagraphIndex.value, selectedChapterParagraphs.value] as const,
    ([index, paragraphs]) => {
      if (index !== null && paragraphs.length > 0 && index >= 0 && index < paragraphs.length) {
        const paragraph = paragraphs[index];
        if (paragraph) {
          contextStore.setSelectedParagraph(paragraph.id);
        } else {
          contextStore.setSelectedParagraph(null);
        }
      } else {
        contextStore.setSelectedParagraph(null);
      }
    },
    { immediate: true },
  );

  watch(
    () => route.path,
    (newPath, oldPath) => {
      const isBookDetailsPage = isBookDetailsRoute(newPath);
      const wasBookDetailsPage = !!oldPath && isBookDetailsRoute(oldPath);

      if (wasBookDetailsPage && !isBookDetailsPage) {
        contextStore.clearContext();
      }
    },
  );

  watch(
    [bookId, settingMenuFromRoute, notesTabFromRoute],
    ([currentBookId, menu, notesTab]) => {
      if (!currentBookId) {
        selectedSettingMenu.value = null;
        return;
      }
      if (menu) {
        selectedSettingMenu.value = menu;
        if (menu === 'notes' && notesTab) {
          activeNotesTab.value = notesTab;
        }
        if (isSmallScreen.value) {
          workspaceMode.value = 'settings';
        }
        contextStore.setContext({
          currentBookId,
          currentChapterId: null,
          hoveredParagraphId: null,
          selectedParagraphId: null,
        });
        return;
      }
      if (route.path === `/books/${currentBookId}`) {
        selectedSettingMenu.value = null;
      }
    },
    { immediate: true },
  );

  const embeddingUnsubscribers: Array<() => void> = [];

  const triggerBackfill = () => {
    if (bookId.value) {
      void EmbeddingQueue.enqueueBacklog(bookId.value);
      void EmbeddingQueue.enqueueChapterBacklog(bookId.value);
    }
  };

  onMounted(() => {
    setTimeout(() => {
      isPageLoading.value = false;
      void calculateStats();
      void calculateTranslationProgress();
    }, 100);
    window.addEventListener('click', handleClick);
    window.addEventListener('mousemove', handleMouseMove);
    window.addEventListener('scroll', handleScroll, true);
    window.addEventListener('keydown', handleKeydown, true);

    if (EmbeddingService.isReady()) {
      triggerBackfill();
    }
    embeddingUnsubscribers.push(
      watch(bookId, (nextId, prevId) => {
        if (nextId && nextId !== prevId && EmbeddingService.isReady()) {
          triggerBackfill();
        }
      }),
      EmbeddingService.addEventListener('ready', () => {
        triggerBackfill();
        scheduleMemoryPreview();
      }),
    );
  });

  onUnmounted(() => {
    // 仅在已经离开书籍页时清理上下文：同一组件在不同书籍子路由间重建时，
    // 旧实例的 onUnmounted 晚于新实例 setup，无条件 clearContext 会把新书上下文擦成 null。
    if (!isBookDetailsRoute(route.path)) {
      contextStore.clearContext();
    }
    embeddingUnsubscribers.forEach((u) => u());
    embeddingUnsubscribers.length = 0;

    cleanupParagraphNavigation();
    window.removeEventListener('keydown', handleKeydown, true);
    window.removeEventListener('click', handleClick);
    window.removeEventListener('mousemove', handleMouseMove);
    window.removeEventListener('scroll', handleScroll, true);
  });

  const {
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
  } = useSearchReplace(
    book,
    selectedChapter,
    selectedChapterParagraphs,
    updateParagraphTranslation,
    currentlyEditingParagraphId,
    saveTranslationState,
    updateSelectedChapterWithContent,
    chapterScrollToIndex,
  );

  const debouncedSearchQuery = ref('');
  let searchDebounceTimer: ReturnType<typeof setTimeout> | null = null;
  watch(
    searchQuery,
    (val) => {
      if (searchDebounceTimer !== null) {
        clearTimeout(searchDebounceTimer);
      }
      if (!val) {
        debouncedSearchQuery.value = '';
        searchDebounceTimer = null;
        return;
      }
      searchDebounceTimer = setTimeout(() => {
        debouncedSearchQuery.value = val;
        searchDebounceTimer = null;
      }, 150);
    },
    { immediate: true },
  );
  onUnmounted(() => {
    if (searchDebounceTimer !== null) {
      clearTimeout(searchDebounceTimer);
      searchDebounceTimer = null;
    }
  });

  // 调用侧与 useKeyboardShortcuts 内部 opts 解构字段一一对应（API 契约），
  // 看起来重复但无法合并：前者是跨 composable 依赖注入，后者是实现内局部变量。
  const { handleKeydown, handleClick, handleMouseMove, handleScroll } = useKeyboardShortcuts({
    // fallow-ignore-next-line code-duplication
    isSearchVisible,
    toggleSearch,
    showReplace,
    nextMatch,
    prevMatch,
    copyAllTranslatedText,
    selectedChapterWithContent,
    selectedChapterParagraphs,
    selectedChapter,
    selectedSettingMenu,
    editMode,
    selectedParagraphIndex,
    isKeyboardNavigating,
    isKeyboardSelected,
    isClickSelected,
    isProgrammaticScrolling,
    lastKeyboardNavigationTime,
    resetNavigationTimeoutId,
    getNonEmptyParagraphIndices,
    findNextNonEmptyParagraph,
    navigateToParagraph,
    startEditingSelectedParagraph,
    canUndo,
    undo,
    canRedo,
    redo,
  });

  const {
    isTranslatingChapter,
    translationProgress: _translationProgress,
    translatingParagraphIds,
    isPolishingChapter,
    polishProgress: _polishProgress,
    polishingParagraphIds,
    isProofreadingChapter,
    proofreadingProgress: _proofreadingProgress,
    proofreadingParagraphIds,
    polishParagraph,
    proofreadParagraph,
    retranslateParagraph,
    translateAllParagraphs,
    continueTranslation,
    retranslateAllParagraphs,
    polishAllParagraphs,
    proofreadAllParagraphs,
    cancelTranslation: _cancelTranslation,
    cancelPolish: _cancelPolish,
    cancelProofreading: _cancelProofreading,
    translationStatus,
    translationButtonLabel,
    translationButtonMenuItems,
    translationButtonClick,
  } = useChapterTranslation(
    book,
    selectedChapter,
    selectedChapterWithContent,
    selectedChapterParagraphs,
    updateSelectedChapterWithContent,
    handleActionInfoToast,
    countUniqueActions,
    saveState,
  );

  watch(
    isSmallScreen,
    (small) => {
      if (!small) {
        workspaceMode.value = 'content';
        return;
      }
      if (selectedSettingMenu.value) {
        workspaceMode.value = 'settings';
      }
    },
    { immediate: true },
  );

  watch(selectedSettingMenu, (menu) => {
    if (!isSmallScreen.value) return;
    if (menu) {
      workspaceMode.value = 'settings';
    }
  });

  const getParagraphTranslationText = (paragraph: Paragraph): string =>
    getSelectedParagraphTranslationText(paragraph, book.value, selectedChapter.value);

  const translatedCharCount = computed(() => {
    if (!selectedChapterParagraphs.value.length) return 0;
    return selectedChapterParagraphs.value.reduce((total, paragraph) => {
      const translationText = getParagraphTranslationText(paragraph);
      return total + translationText.length;
    }, 0);
  });

  const termPopover = ref<{ toggle: (event: Event) => void; hide: () => void } | null>(null);
  const showEditTermDialog = ref(false);
  const editingTerm = ref<Terminology | null>(null);
  const isSavingTerm = ref(false);
  const termDialogMode = ref<'add' | 'edit'>('edit');

  let cachedChapterText: { content: unknown; text: string } | null = null;
  const getCachedChapterContentText = (chapter: Chapter | null): string => {
    if (!chapter || !Array.isArray(chapter.content)) return '';
    if (cachedChapterText && cachedChapterText.content === chapter.content) {
      return cachedChapterText.text;
    }
    const text = getChapterContentText(chapter);
    cachedChapterText = { content: chapter.content, text };
    return text;
  };

  let usedTermsCache: {
    content: unknown;
    terms: Terminology[];
    result: Terminology[];
  } | null = null;
  const usedTerms = computed(() => {
    const chapter = selectedChapterWithContent.value;
    const terms = stableTerminologies.value;
    if (!chapter || terms.length === 0 || !Array.isArray(chapter.content)) return [];
    if (
      usedTermsCache &&
      usedTermsCache.content === chapter.content &&
      usedTermsCache.terms === terms
    ) {
      return usedTermsCache.result;
    }
    const text = getCachedChapterContentText(chapter);
    if (!text) return [];
    const result = findUniqueTermsInText(text, terms);
    usedTermsCache = { content: chapter.content, terms, result };
    return result;
  });

  const usedTermCount = computed(() => usedTerms.value.length);

  const toggleTermPopover = (event: Event) => {
    termPopover.value?.toggle(event);
  };

  const closePopover = (popoverRef: { hide: () => void } | null) => {
    if (popoverRef) popoverRef.hide();
  };

  const closePopoverAndUpdateContext = (popoverRef: { hide: () => void } | null) => {
    closePopover(popoverRef);
    if (bookId.value) {
      contextStore.setContext({
        currentBookId: bookId.value,
        currentChapterId: null,
        hoveredParagraphId: null,
        selectedParagraphId: null,
      });
    }
  };

  const openCreateTermDialog = () => {
    editingTerm.value = null;
    termDialogMode.value = 'add';
    showEditTermDialog.value = true;
    closePopoverAndUpdateContext(termPopover.value);
  };

  const characterPopover = ref<{ toggle: (event: Event) => void; hide: () => void } | null>(null);
  const showEditCharacterDialog = ref(false);
  const editingCharacter = ref<CharacterSetting | null>(null);
  const isSavingCharacter = ref(false);

  let usedCharactersCache: {
    content: unknown;
    chars: CharacterSetting[];
    result: CharacterSetting[];
  } | null = null;
  const usedCharacters = computed(() => {
    const chapter = selectedChapterWithContent.value;
    const chars = stableCharacterSettings.value;
    if (!chapter || chars.length === 0 || !Array.isArray(chapter.content)) return [];
    if (
      usedCharactersCache &&
      usedCharactersCache.content === chapter.content &&
      usedCharactersCache.chars === chars
    ) {
      return usedCharactersCache.result;
    }
    const text = getCachedChapterContentText(chapter);
    if (!text) return [];
    const result = findUniqueCharactersInText(text, chars);
    usedCharactersCache = { content: chapter.content, chars, result };
    return result;
  });

  const usedCharacterCount = computed(() => usedCharacters.value.length);
  const usedMemoryCount = computed(() => usedMemoryReferences.value.length);

  const memoryPopover = ref<InstanceType<typeof Popover> | null>(null);
  const isMemoryPopoverOpen = ref(false);
  const showMemoryDetailDialog = ref(false);
  const detailMemory = ref<Memory | null>(null);
  const {
    usedMemoryReferences,
    isLoadingMemoryReferences,
    mergedScoreBreakdowns,
    refreshReferencedMemories,
    scheduleMemoryPreview,
  } = useMemoryReferences(book, selectedChapterWithContent, usedTerms, usedCharacters, {
    deferRefresh: () => activeTranslationTaskCount.value > 0 && !isMemoryPopoverOpen.value,
  });

  useCloudBookMemoryPreloader({
    bookId,
    onHydrated: () => {
      scheduleMemoryPreview();
    },
  });

  const handleToggleMemoryPopover = (event: Event) => {
    memoryPopover.value?.toggle(event);
  };

  const handleMemoryPopoverShow = () => {
    isMemoryPopoverOpen.value = true;
  };

  const handleMemoryPopoverHide = () => {
    isMemoryPopoverOpen.value = false;
  };

  const closeMemoryPopover = () => {
    memoryPopover.value?.hide();
  };
  void closeMemoryPopover;

  const handleViewMemory = async (memoryId: string) => {
    if (!bookId.value) return;
    try {
      const memory = await getMemory(bookId.value, memoryId);
      if (memory) {
        detailMemory.value = memory;
        showMemoryDetailDialog.value = true;
      }
    } catch (error) {
      console.error('Failed to load memory detail:', error);
    }
  };

  /** 基底没有保存记忆时的说明：内容或摘要为空，或这条记忆已经不在 */
  const MEMORY_ISSUES: Record<string, MessageKey> = {
    CONTENT_REQUIRED: 'aiEntityFeedback.memoryContentRequired',
    SUMMARY_REQUIRED: 'aiEntityFeedback.memorySummaryRequired',
  };

  const handleMemorySave = async (memoryId: string, summary: string, content: string) => {
    if (!bookId.value) return;
    try {
      // 与 Agent 更新记忆用同一个操作：内容与摘要去掉首尾空白，都不能为空
      const saved = await saveMemory(
        bookId.value,
        { id: memoryId, content, summary },
        { mode: 'update' },
      );
      if (!saved.ok) {
        toast.add({
          severity: 'error',
          summary: translateText(settings.uiLocale, 'translationUi.saveFailed'),
          detail: translateText(
            settings.uiLocale,
            MEMORY_ISSUES[saved.reason] ?? 'aiEntityFeedback.memoryMissing',
            { id: memoryId },
          ),
          life: 3000,
        });
        return;
      }
      if (detailMemory.value?.id === memoryId) {
        detailMemory.value = saved.memory;
      }
      await refreshReferencedMemories();
    } catch (error) {
      console.error('Failed to save memory:', error);
    }
  };

  const handleMemoryDelete = async (memory: Memory) => {
    if (!bookId.value) return;
    try {
      // 已经不在的记忆同样关掉详情并刷新引用
      await deleteMemory(bookId.value, memory.id);
      showMemoryDetailDialog.value = false;
      await refreshReferencedMemories();
    } catch (error) {
      console.error('Failed to delete memory:', error);
    }
  };

  const toggleCharacterPopover = (event: Event) => {
    characterPopover.value?.toggle(event);
  };

  const keyboardShortcutsPopover = ref<{ toggle: (event: Event) => void } | null>(null);

  const toggleKeyboardShortcutsPopover = (event: Event) => {
    keyboardShortcutsPopover.value?.toggle(event);
  };

  const chapterSettingsPopover = ref<{ toggle: (event: Event) => void } | null>(null);

  const toggleChapterSettingsPopover = (event: Event) => {
    chapterSettingsPopover.value?.toggle(event);
  };

  /**
   * 保存当前章节的指令覆盖（整体替换，空的清除），与 Agent 改章节指令用同一个操作。
   * 表单没有带章节指令、或没有选中章节时不写入，返回 false。
   */
  const saveChapterInstructionOverrides = async (
    bookValue: NonNullable<typeof book.value>,
    data: ChapterSettingsFormData,
  ): Promise<boolean> => {
    const chapter = selectedChapter.value;
    if (!chapter || !hasChapterInstructionPayload(data)) return false;
    const plan = planInstructionsUpdate(
      chapter,
      {
        translation: data.translationInstructions ?? '',
        polish: data.polishInstructions ?? '',
        proofreading: data.proofreadingInstructions ?? '',
      },
      'replace',
    );
    if (!plan.ok) return false;
    await saveInstructions(bookValue, chapter, plan.next, bookValue.targetLanguage ?? 'zh-CN');
    if (selectedChapterWithContent.value?.id === chapter.id) {
      selectedChapterWithContent.value = {
        ...selectedChapterWithContent.value,
        translationInstructions: plan.next.translation || undefined,
        polishInstructions: plan.next.polish || undefined,
        proofreadingInstructions: plan.next.proofreading || undefined,
      };
    }
    return true;
  };

  const handleSaveChapterSettings = async (data: ChapterSettingsFormData) => {
    if (!book.value) return;
    const savedBookId = book.value.id;
    try {
      // 书籍级设置只写表单带来的项：桌面「章节设置」弹窗只提交章节指令，
      // 此时书籍级字段必须保持原样（防误清）。书籍级指令在 bookInstructions 里，
      // 同名的三个字段是章节级的，另行保存
      const {
        bookInstructions,
        translationInstructions: _translation,
        polishInstructions: _polish,
        proofreadingInstructions: _proofreading,
        ...bookSettings
      } = data;
      const bookLevel = await saveBookTranslationSettings(savedBookId, {
        ...bookSettings,
        ...(bookInstructions ? { instructions: bookInstructions } : {}),
      });
      if (!bookLevel.ok) throw new Error(bookLevel.reason);
      // 目标语言可能刚被改掉：章节指令按保存之后的书写入
      const chapterLevel = await saveChapterInstructionOverrides(
        booksStore.getBookById(savedBookId) ?? book.value,
        data,
      );
      const savedItems: string[] = [];
      if (bookLevel.changed)
        savedItems.push(translateText(settings.uiLocale, 'translationUi.globalSettings'));
      if (chapterLevel)
        savedItems.push(translateText(settings.uiLocale, 'translationUi.chapterInstructions'));
      toast.add({
        severity: 'success',
        summary: translateText(settings.uiLocale, 'translationUi.saved'),
        detail: translateText(settings.uiLocale, 'translationUi.savedSettings', {
          items: savedItems.join(translateText(settings.uiLocale, 'translationUi.settingsJoin')),
        }),
        life: 3000,
      });
    } catch (error) {
      console.error('保存设置失败:', error);
      toast.add({
        severity: 'error',
        summary: translateText(settings.uiLocale, 'translationUi.saveFailed'),
        detail: localizedErrorMessage(
          error,
          settings.uiLocale,
          'translationUi.settingsSaveUnknown',
        ),
        life: 3000,
      });
    }
  };

  const openCreateCharacterDialog = () => {
    editingCharacter.value = null;
    showEditCharacterDialog.value = true;
    closePopoverAndUpdateContext(characterPopover.value);
  };

  const openEditCharacterDialog = (character: CharacterSetting) => {
    editingCharacter.value = character;
    showEditCharacterDialog.value = true;
    closePopoverAndUpdateContext(characterPopover.value);
  };

  type CharacterFormData = {
    name: string;
    sex?: 'male' | 'female' | 'other' | undefined;
    translation: string;
    description: string;
    speakingStyle: string;
    aliases: Array<{ name: string; translation: string }>;
  };

  /** 基底没有通过术语 / 角色的校验，或要改的条目已经不在时的说明 */
  const entityIssueText = (kind: EntityKind, issue: EntityWriteIssue, id = ''): string => {
    const pick = (term: MessageKey, character: MessageKey) =>
      translateText(settings.uiLocale, kind === 'term' ? term : character, { id });
    switch (issue) {
      case 'NAME_BLANK':
        return pick('translationUi.termNameRequired', 'translationUi.characterNameRequired');
      case 'TRANSLATION_BLANK':
        // 译名可以留空（之后由 AI 补），不能只有空白：与设定面板用同一句说明
        return translateText(settings.uiLocale, 'panelUi.translationBlank');
      case 'CREATE_FIELDS_REQUIRED':
        return pick(
          'aiEntityFeedback.termTranslationRequired',
          'aiEntityFeedback.characterTranslationRequired',
        );
      case 'SEX_INVALID':
        return translateText(settings.uiLocale, 'aiEntityFeedback.characterSexInvalid');
      case 'ALIAS_INVALID':
        return translateText(settings.uiLocale, 'aiEntityFeedback.aliasInvalid');
      case 'NAME_AMBIGUOUS':
        return pick('aiEntityFeedback.ambiguousTerm', 'aiEntityFeedback.ambiguousCharacter');
      default:
        return pick('aiEntityFeedback.termMissing', 'aiEntityFeedback.characterMissing');
    }
  };

  /**
   * 经由基底新增或修改一个术语 / 角色（与 Agent 的同名工具是同一个操作）：先校验，
   * 通过了才记撤销点并写入。不合格或条目已经不在时提示原因并返回 false；
   * 重名等存储层的拒绝照常抛出，由调用方提示。
   */
  const saveEntityFromForm = async (
    kind: EntityKind,
    bookValue: NonNullable<typeof book.value>,
    editingId: string | undefined,
    input: EntityPatchInput,
    undoLabel: MessageKey,
  ): Promise<boolean> => {
    const notify = (issue: EntityWriteIssue) =>
      toast.add({
        severity: 'error',
        summary: translateText(settings.uiLocale, 'translationUi.saveFailed'),
        detail: entityIssueText(kind, issue, editingId),
        life: 3000,
      });
    // 与设定面板同一套手动编辑约定：清空译名就是清除它，新建可以先不给译名
    const checked = normalizeEntityPatch(kind, input, {
      emptyTranslation: MANUAL_ENTITY_WRITE.emptyTranslation,
      translationOptional: MANUAL_ENTITY_WRITE.translationOptional,
      create: !editingId,
    });
    if (!checked.ok) {
      notify(checked.issue);
      return false;
    }
    saveState(translateText(settings.uiLocale, undoLabel));
    const result = await writeEntity(
      kind,
      bookValue.id,
      bookValue.targetLanguage ?? 'zh-CN',
      { id: editingId, input },
      { mode: editingId ? 'update' : 'create', ...MANUAL_ENTITY_WRITE },
    );
    if (!result.ok) notify(result.issue);
    return result.ok;
  };

  const addCharacterFromForm = async (
    bookValue: NonNullable<typeof book.value>,
    data: CharacterFormData,
  ): Promise<boolean> => {
    const saved = await saveEntityFromForm(
      'character',
      bookValue,
      undefined,
      data,
      'translationUi.addCharacterState',
    );
    if (!saved) return false;
    toast.add({
      severity: 'success',
      summary: translateText(settings.uiLocale, 'translationUi.saved'),
      detail: translateText(settings.uiLocale, 'translationUi.characterAdded', { name: data.name }),
      life: 3000,
    });
    return true;
  };

  const updateExistingCharacter = async (
    bookValue: NonNullable<typeof book.value>,
    editing: CharacterSetting,
    data: CharacterFormData,
  ): Promise<boolean> => {
    const saved = await saveEntityFromForm(
      'character',
      bookValue,
      editing.id,
      data,
      'translationUi.saveCharacterState',
    );
    if (!saved) return false;
    toast.add({
      severity: 'success',
      summary: translateText(settings.uiLocale, 'translationUi.saved'),
      detail: translateText(settings.uiLocale, 'translationUi.characterUpdated', {
        name: data.name,
      }),
      life: 3000,
    });
    return true;
  };

  const handleSaveCharacter = async (data: CharacterFormData) => {
    if (!book.value) return;
    if (!data.name) {
      toast.add({
        severity: 'error',
        summary: translateText(settings.uiLocale, 'translationUi.saveFailed'),
        detail: translateText(settings.uiLocale, 'translationUi.characterNameRequired'),
        life: 3000,
      });
      return;
    }

    isSavingCharacter.value = true;
    try {
      const saved = editingCharacter.value
        ? await updateExistingCharacter(book.value, editingCharacter.value, data)
        : await addCharacterFromForm(book.value, data);
      if (!saved) return;
      showEditCharacterDialog.value = false;
      editingCharacter.value = null;
    } catch (error) {
      console.error('保存角色失败:', error);
      const errorMessage = localizedErrorMessage(
        error,
        settings.uiLocale,
        'translationUi.characterSaveUnknown',
      );
      toast.add({
        severity: 'error',
        summary: translateText(settings.uiLocale, 'translationUi.saveFailed'),
        detail: errorMessage,
        life: 3000,
      });
    } finally {
      isSavingCharacter.value = false;
    }
  };

  const showDeleteCharacterConfirm = ref(false);
  const deletingCharacter = ref<CharacterSetting | null>(null);
  const isDeletingCharacter = ref(false);

  const openDeleteCharacterConfirm = (character: CharacterSetting) => {
    deletingCharacter.value = character;
    showDeleteCharacterConfirm.value = true;
    closePopover(characterPopover.value);
  };

  const confirmDeleteCharacter = async () => {
    if (!book.value || !deletingCharacter.value || isDeletingCharacter.value) return;

    isDeletingCharacter.value = true;
    try {
      saveState(translateText(settings.uiLocale, 'translationUi.deleteCharacterState'));
      // 已经不在的角色同样当作删掉了
      await deleteEntity('character', book.value.id, deletingCharacter.value.id);
      toast.add({
        severity: 'success',
        summary: translateText(settings.uiLocale, 'translationUi.deleted'),
        detail: translateText(settings.uiLocale, 'translationUi.characterDeleted', {
          name: deletingCharacter.value.name,
        }),
        life: 3000,
      });
      showDeleteCharacterConfirm.value = false;
      deletingCharacter.value = null;
    } catch (error) {
      console.error('删除角色失败:', error);
      toast.add({
        severity: 'error',
        summary: translateText(settings.uiLocale, 'translationUi.deleteFailed'),
        detail: translateText(settings.uiLocale, 'translationUi.characterDeleteUnknown'),
        life: 3000,
      });
    } finally {
      isDeletingCharacter.value = false;
    }
  };

  const openEditTermDialog = (term: Terminology) => {
    editingTerm.value = term;
    termDialogMode.value = 'edit';
    showEditTermDialog.value = true;
    closePopoverAndUpdateContext(termPopover.value);
  };

  type TermFormData = { name: string; translation: string; description: string };

  const addTerm = async (
    bookValue: NonNullable<typeof book.value>,
    data: TermFormData,
  ): Promise<boolean> => {
    const saved = await saveEntityFromForm(
      'term',
      bookValue,
      undefined,
      data,
      'translationUi.addTermState',
    );
    if (!saved) return false;
    toast.add({
      severity: 'success',
      summary: translateText(settings.uiLocale, 'translationUi.saved'),
      detail: translateText(settings.uiLocale, 'translationUi.termAdded', { name: data.name }),
      life: 3000,
    });
    termDialogMode.value = 'edit';
    return true;
  };

  const updateExistingTerm = async (
    bookValue: NonNullable<typeof book.value>,
    editing: Terminology,
    data: TermFormData,
  ): Promise<boolean> => {
    const saved = await saveEntityFromForm(
      'term',
      bookValue,
      editing.id,
      data,
      'translationUi.saveTermState',
    );
    if (!saved) return false;
    toast.add({
      severity: 'success',
      summary: translateText(settings.uiLocale, 'translationUi.saved'),
      detail: translateText(settings.uiLocale, 'translationUi.termUpdated', { name: data.name }),
      life: 3000,
    });
    return true;
  };

  const handleSaveTerm = async (data: TermFormData) => {
    if (!book.value) return;
    if (!data.name) {
      toast.add({
        severity: 'error',
        summary: translateText(settings.uiLocale, 'translationUi.saveFailed'),
        detail: translateText(settings.uiLocale, 'translationUi.termNameRequired'),
        life: 3000,
      });
      return;
    }

    isSavingTerm.value = true;
    try {
      if (termDialogMode.value === 'add') {
        if (!(await addTerm(book.value, data))) return;
      } else {
        if (!editingTerm.value) return;
        const updated = await updateExistingTerm(book.value, editingTerm.value, data);
        if (!updated) return;
      }
      showEditTermDialog.value = false;
      editingTerm.value = null;
    } catch (error) {
      console.error('保存术语失败:', error);
      const errorMessage = localizedErrorMessage(
        error,
        settings.uiLocale,
        'translationUi.termSaveUnknown',
      );
      toast.add({
        severity: 'error',
        summary: translateText(settings.uiLocale, 'translationUi.saveFailed'),
        detail: errorMessage,
        life: 3000,
      });
    } finally {
      isSavingTerm.value = false;
    }
  };

  const showDeleteTermConfirm = ref(false);
  const deletingTerm = ref<Terminology | null>(null);
  const isDeletingTerm = ref(false);

  const openDeleteTermConfirm = (term: Terminology) => {
    deletingTerm.value = term;
    showDeleteTermConfirm.value = true;
    closePopover(termPopover.value);
  };

  const confirmDeleteTerm = async () => {
    if (!book.value || !deletingTerm.value || isDeletingTerm.value) return;

    isDeletingTerm.value = true;
    try {
      saveState(translateText(settings.uiLocale, 'translationUi.deleteTermState'));
      // 已经不在的术语同样当作删掉了
      await deleteEntity('term', book.value.id, deletingTerm.value.id);
      toast.add({
        severity: 'success',
        summary: translateText(settings.uiLocale, 'translationUi.deleted'),
        detail: translateText(settings.uiLocale, 'translationUi.termDeleted', {
          name: deletingTerm.value.name,
        }),
        life: 3000,
      });
      showDeleteTermConfirm.value = false;
      deletingTerm.value = null;
    } catch (error) {
      console.error('删除术语失败:', error);
      toast.add({
        severity: 'error',
        summary: translateText(settings.uiLocale, 'translationUi.deleteFailed'),
        detail: translateText(settings.uiLocale, 'translationUi.termDeleteUnknown'),
        life: 3000,
      });
    } finally {
      isDeletingTerm.value = false;
    }
  };

  const isSavingBook = ref(false);

  const handleBookSave = async (formData: Partial<Novel>) => {
    if (!book.value || isSavingBook.value) return;

    isSavingBook.value = true;
    try {
      // 撤销点在表单通过校验之后才记；撤销只恢复本次表单写入的字段，
      // 不回滚保存之后其他流程写入的译文、卷章节等
      const saved = await saveBookFormChanges(book.value, formData, {
        beforeWrite: () =>
          saveState(translateText(settings.uiLocale, 'translationUi.editBookState')),
      });
      if (!saved.ok) {
        toast.add({
          severity: 'error',
          summary: translateText(settings.uiLocale, 'bookDialogUi.saveFailed'),
          detail: translateText(settings.uiLocale, bookFormIssueKey(saved.reason)),
          life: 3000,
        });
        return;
      }
      showBookDialog.value = false;
      toast.add({
        severity: 'success',
        summary: translateText(settings.uiLocale, 'translationUi.updated'),
        detail: translateText(settings.uiLocale, 'translationUi.bookUpdated', {
          name: saved.title,
        }),
        life: 3000,
        onRevert: saved.revert,
      });
    } finally {
      isSavingBook.value = false;
    }
  };

  return {
    // stores + router
    router,
    booksStore,
    aiProcessingStore,
    aiModelsStore,
    uiStore,
    // device state
    isPhone,
    isTablet,
    isSmallScreen,
    // book + chapter
    book,
    bookId,
    chapterBatch,
    volumes,
    sortedVolumes,
    catalogSortOrder,
    isCatalogReversed,
    toggleCatalogSortOrder,
    volumeOptions,
    selectedChapter,
    selectedChapterId,
    selectedChapterWithContent,
    selectedChapterParagraphs,
    prevChapter,
    nextChapter,
    isLoadingChapterContent,
    // workspace mode + settings menu + page loading
    workspaceMode,
    selectedSettingMenu,
    activeNotesTab,
    isTabletSidebarOpen,
    toggleTabletSidebar,
    isTabletCatalogManaging,
    toggleTabletCatalogManage,
    enterTabletBatchSelection,
    isPageLoading,
    isStatsCalculating,
    stats,
    // refs
    scrollableContentRef,
    chapterContentPanelRef,
    setScrollableContentRef,
    setChapterContentPanelRef,
    setCatalogScrollElement,
    // 章节虚拟滚动：当前编辑段落 id（钉住）+ 注册按索引滚动的回调
    currentlyEditingParagraphId,
    registerChapterScroller,
    // volume / chapter operations
    isVolumeExpanded,
    toggleVolumeById,
    onToggleVolume,
    onNavigateToChapter,
    onNavigateToChapterList,
    onEditVolume,
    onDeleteVolume,
    onEditChapter,
    onDeleteChapter,
    onDragStart,
    onDragEnd,
    onDragOver,
    onDrop,
    onDragLeave,
    onMoveChapter,
    isMovingChapter,
    draggedChapter,
    dragOverVolumeId,
    dragOverIndex,
    // dialog state (chapter/volume management)
    showAddVolumeDialog,
    showAddChapterDialog,
    isAddingVolume,
    isAddingChapter,
    handleAddVolume,
    handleAddChapter,
    openAddChapterDialog,
    showEditVolumeDialog,
    showEditChapterDialog,
    editingVolumeTitle,
    editingVolumeTranslation,
    editingChapterTitle,
    editingChapterTranslation,
    editingChapterTargetVolumeId,
    editingChapterTranslationInstructions,
    editingChapterPolishInstructions,
    editingChapterProofreadingInstructions,
    editingChapterWebUrl,
    editingChapterLastUpdated,
    editingChapterLastEdited,
    editingChapterCreatedAt,
    openEditChapterDialog,
    handleEditVolume,
    handleEditChapter,
    showDeleteVolumeConfirm,
    showDeleteChapterConfirm,
    deletingVolumeTitle,
    deletingChapterTitle,
    handleDeleteVolume,
    handleDeleteChapter,
    isEditingVolume,
    isEditingChapter,
    isDeletingVolume,
    isDeletingChapter,
    // book / scraper dialog
    showBookDialog,
    isSavingBook,
    openBookDialog,
    handleBookSave,
    getCoverUrl,
    // settings navigation
    navigateToNotesSetting,
    selectNotesTab,
    navigateToTranslationSetting,
    navigateToUpdateSetting,
    // workspace switcher
    switchWorkspaceMode,
    activeTranslationTaskCount,
    // mobile-specific derived
    mobileActiveTab,
    switchMobileTab,
    mobileBookProgress,
    mobileSelectedParagraphId,
    showMobileBatchPicker,
    mobileReaderModelName,
    mobileReaderStats,
    mobileBatchBusy: computed(
      () => isTranslatingChapter.value || isPolishingChapter.value || isProofreadingChapter.value,
    ),
    mobileBatchMenuItems: computed<MenuItem[]>(() => {
      const items: MenuItem[] = [];
      const status = translationStatus.value;

      if (status.hasNone) {
        items.push({
          label: translateText(settings.uiLocale, 'readerUi.translateChapter'),
          icon: 'pi pi-sparkles',
          command: () => void translateAllParagraphs(),
        });
      } else if (status.hasPartial) {
        items.push({
          label: translateText(settings.uiLocale, 'readerUi.continueTranslation'),
          icon: 'pi pi-play',
          command: () => void continueTranslation(),
        });
      }
      if (status.hasPartial || status.hasAll) {
        items.push({
          label: translateText(settings.uiLocale, 'readerUi.polishChapter'),
          icon: 'pi pi-pencil',
          command: () => void polishAllParagraphs(),
        });
        items.push({
          label: translateText(settings.uiLocale, 'readerUi.proofreadChapter'),
          icon: 'pi pi-check-circle',
          command: () => void proofreadAllParagraphs(),
        });
      }
      if (status.hasPartial || status.hasAll) {
        items.push({ separator: true });
        items.push({
          label: translateText(settings.uiLocale, 'readerUi.retranslate'),
          icon: 'pi pi-refresh',
          class: 'mbr-menu-danger',
          command: () => void retranslateAllParagraphs(),
        });
      }
      return items;
    }),
    openMobileBatchPicker: () => {
      showMobileBatchPicker.value = true;
    },
    closeMobileBatchPicker: () => {
      showMobileBatchPicker.value = false;
    },
    runMobileBatchItem: (item: MenuItem) => {
      // 关闭抽屉再执行 item.command —— picker 里所有条目都是用箭头函数
      // 写成 `() => void someAction()`，忽略 event 参数，所以传个空的占位即可
      showMobileBatchPicker.value = false;
      if (typeof item.command === 'function') {
        item.command({ originalEvent: new Event('click'), item });
      }
    },
    // 手机阅读页的进度按钮：打开任务中心底部抽屉
    openMobileTranslationProgress: () => taskCenter?.toggle(),
    continueReadingChapter,
    formatRelativeDate,
    continueReadingOnPhone,
    formatWordCount: (count: number | null) => formatWordCount(count, settings.uiLocale),
    getVolumeDisplayTitle,
    getChapterDisplayTitle,
    hasTranslationProgress,
    chapterStatus,
    chapterStatusPercent,
    volumeDoneCount,
    chapterStatusIcon,
    chapterStatusColor,
    chapterStatusTextColor,
    chapterStatusLabel,
    stableTerminologies,
    stableCharacterSettings,
    // content panel (desktop) state
    editMode,
    editModeOptions,
    originalTextEditValue,
    translatedCharCount,
    // popovers & exports
    exportMenuRef,
    exportMenuItems,
    toggleExportMenu,
    termPopover,
    characterPopover,
    memoryPopover,
    keyboardShortcutsPopover,
    chapterSettingsPopover,
    // memory
    isMemoryPopoverOpen,
    usedMemoryReferences,
    isLoadingMemoryReferences,
    mergedScoreBreakdowns,
    showMemoryDetailDialog,
    detailMemory,
    handleToggleMemoryPopover,
    handleMemoryPopoverShow,
    handleMemoryPopoverHide,
    handleViewMemory,
    handleMemorySave,
    handleMemoryDelete,
    // term & character
    showEditTermDialog,
    editingTerm,
    isSavingTerm,
    termDialogMode,
    showEditCharacterDialog,
    editingCharacter,
    isSavingCharacter,
    showDeleteCharacterConfirm,
    deletingCharacter,
    isDeletingCharacter,
    showDeleteTermConfirm,
    deletingTerm,
    isDeletingTerm,
    toggleTermPopover,
    toggleCharacterPopover,
    openCreateTermDialog,
    openEditTermDialog,
    openCreateCharacterDialog,
    openEditCharacterDialog,
    openDeleteCharacterConfirm,
    openDeleteTermConfirm,
    handleSaveTerm,
    handleSaveCharacter,
    confirmDeleteCharacter,
    confirmDeleteTerm,
    toggleKeyboardShortcutsPopover,
    toggleChapterSettingsPopover,
    handleSaveChapterSettings,
    // undo/redo
    canUndo,
    canRedo,
    undoDescription,
    redoDescription,
    undo,
    redo,
    // edit mode actions
    cancelOriginalTextEdit,
    saveOriginalTextEdit,
    // paragraph translation / navigation
    updateParagraphTranslation,
    selectParagraphTranslation,
    retranslateParagraph,
    polishParagraph,
    proofreadParagraph,
    handleParagraphClick,
    handleParagraphEditStart,
    handleParagraphEditStop,
    paragraphCardRefs,
    selectedParagraphIndex,
    isKeyboardSelected,
    isClickSelected,
    // chapter translation status
    translatingParagraphIds,
    polishingParagraphIds,
    proofreadingParagraphIds,
    isTranslatingChapter,
    isPolishingChapter,
    translationStatus,
    translationButtonLabel,
    translationButtonMenuItems,
    translationButtonClick,
    // search
    isSearchVisible,
    showReplace,
    searchQuery,
    replaceQuery,
    searchMatches,
    currentSearchMatchIndex,
    debouncedSearchQuery,
    toggleSearch,
    nextMatch,
    prevMatch,
    replaceCurrent,
    replaceAll,
    // paragraph translation text helpers
    getParagraphModelName,
    getParagraphTranslationText,
    // used terms / characters
    usedTerms,
    usedTermCount,
    usedCharacters,
    usedCharacterCount,
    usedMemoryCount,
  };
}

// Convenience alias so variants can type-import without importing the function
export type { Ref, ComputedRef };
