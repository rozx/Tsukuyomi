import { useI18n } from 'vue-i18n';
import { computed, onUnmounted, ref, watch, inject, provide, type InjectionKey } from 'vue';
import { useRouter } from 'vue-router';
import { v4 as uuidv4 } from 'uuid';
import { useBooksStore } from 'src/stores/books';
import { useCoverHistoryStore } from 'src/stores/cover-history';
import { useSettingsStore } from 'src/stores/settings';
import { useContextStore } from 'src/stores/context';
import { describeAppPage } from 'src/services/agent-base/app/app-context';
import { useToastWithHistory } from 'src/composables/useToastHistory';
import { useNovelCharCount } from 'src/composables/useNovelCharCount';
import {
  bookFormIssueKey,
  createSaveNewBookHandler,
  saveBookFormChanges,
} from 'src/composables/shared/useBookImportActions';
import { setBookStarred } from 'src/services/agent-base/library/book-info';
import {
  deleteBook as deleteLibraryBook,
  restoreDeletedBook,
} from 'src/services/agent-base/library/library';
import { useBookUpdateCheck } from 'src/composables/books-page/useBookUpdateCheck';
import { CoverService } from 'src/services/cover-service';
import { MemoryService } from 'src/services/memory-service';
import type { Memory } from 'src/models/memory';
import { SettingsService } from 'src/services/settings-service';
import type { Novel } from 'src/models/novel';
import { getTotalChapters as utilGetTotalChapters } from 'src/utils';
import { useLibraryFormatting } from 'src/composables/shared/useLibraryFormatting';
import { isConfirmationTextMatch } from 'src/utils/text-utils';
import { cloneDeep } from 'lodash';
import { localizedErrorMessage } from 'src/utils/localized-error';
import { isNavTabEnabled } from 'src/constants/features';

export type BooksPageContext = ReturnType<typeof createBooksPageContext>;

const BOOKS_PAGE_KEY: InjectionKey<BooksPageContext> = Symbol('books-page');

export function provideBooksPage(): BooksPageContext {
  const ctx = createBooksPageContext();
  provide(BOOKS_PAGE_KEY, ctx);
  return ctx;
}

export function injectBooksPage(): BooksPageContext {
  const ctx = inject(BOOKS_PAGE_KEY);
  if (!ctx) {
    throw new Error(
      'injectBooksPage() called outside a BooksPage dispatcher — ensure the variant is mounted by BooksPage.vue.',
    );
  }
  return ctx;
}

function createBooksPageContext() {
  const { t, locale } = useI18n();
  const router = useRouter();
  const booksStore = useBooksStore();
  const coverHistoryStore = useCoverHistoryStore();
  const settingsStore = useSettingsStore();
  const contextStore = useContextStore();
  const toast = useToastWithHistory();
  const updateCheck = useBookUpdateCheck({ books: () => booksStore.books });

  // 对话框状态
  const showAddDialog = ref(false);
  const showEditDialog = ref(false);
  const selectedBook = ref<Novel | null>(null);

  // 删除确认对话框状态
  const showDeleteConfirm = ref(false);
  const deleteConfirmInput = ref('');
  const bookToDelete = ref<Novel | null>(null);

  // 文件输入引用
  const fileInputRef = ref<HTMLInputElement | null>(null);

  // 排序菜单
  const sortMenuRef = ref<{
    toggle: (event: Event) => void;
    show: (event: Event) => void;
    hide: () => void;
  } | null>(null);
  const sortMenuItems = computed(() =>
    sortOptions.value.map((option) => ({
      label: option.label,
      icon: selectedSort.value === option.value ? 'pi pi-check' : '',
      command: () => {
        selectedSort.value = option.value;
      },
    })),
  );

  const searchQuery = ref('');

  const getTotalChapters = utilGetTotalChapters;
  const { loadBookCharCount, getTotalWords, isLoadingCharCount } = useNovelCharCount();

  type SortOption = {
    label: string;
    value: string;
    sortFn: (a: Novel, b: Novel) => number;
  };

  const sortOptions = computed<SortOption[]>(() => [
    {
      label: t('libraryUi.sortDefault'),
      value: 'default',
      sortFn: (a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime(),
    },
    {
      label: t('libraryUi.sortTitleAsc'),
      value: 'title-asc',
      sortFn: (a, b) => a.title.localeCompare(b.title, locale.value),
    },
    {
      label: t('libraryUi.sortTitleDesc'),
      value: 'title-desc',
      sortFn: (a, b) => b.title.localeCompare(a.title, locale.value),
    },
    {
      label: t('libraryUi.sortCreatedDesc'),
      value: 'created-desc',
      sortFn: (a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime(),
    },
    {
      label: t('libraryUi.sortCreatedAsc'),
      value: 'created-asc',
      sortFn: (a, b) => new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime(),
    },
    {
      label: t('libraryUi.sortUpdatedDesc'),
      value: 'updated-desc',
      sortFn: (a, b) => new Date(b.lastEdited).getTime() - new Date(a.lastEdited).getTime(),
    },
    {
      label: t('libraryUi.sortUpdatedAsc'),
      value: 'updated-asc',
      sortFn: (a, b) => new Date(a.lastEdited).getTime() - new Date(b.lastEdited).getTime(),
    },
    {
      label: t('libraryUi.sortChaptersDesc'),
      value: 'chapters-desc',
      sortFn: (a, b) => getTotalChapters(b) - getTotalChapters(a),
    },
    {
      label: t('libraryUi.sortChaptersAsc'),
      value: 'chapters-asc',
      sortFn: (a, b) => getTotalChapters(a) - getTotalChapters(b),
    },
    {
      label: t('libraryUi.sortWordsDesc'),
      value: 'words-desc',
      sortFn: (a, b) => getTotalWords(b) - getTotalWords(a),
    },
    {
      label: t('libraryUi.sortWordsAsc'),
      value: 'words-asc',
      sortFn: (a, b) => getTotalWords(a) - getTotalWords(b),
    },
    {
      label: t('libraryUi.sortStarred'),
      value: 'starred',
      sortFn: (a, b) => {
        const aStarred = a.starred || false;
        const bStarred = b.starred || false;
        if (aStarred === bStarred) {
          return new Date(b.lastEdited).getTime() - new Date(a.lastEdited).getTime();
        }
        return aStarred ? -1 : 1;
      },
    },
  ]);

  const selectedSort = computed({
    get: () => settingsStore.booksSortOption || 'default',
    set: (value: string) => {
      void settingsStore.setBooksSortOption(value);
    },
  });

  // 分割按钮菜单项
  /** AI 导入工作台（受回退开关控制）：书库的添加入口，手机上也靠它进入导入页 */
  const canAiImport = isNavTabEnabled('import');
  const openAiImport = () => {
    void router.push('/import');
  };

  const addBookMenuItems = computed(() => [
    {
      label: t('libraryUi.importWeb'),
      icon: 'pi pi-globe',
      command: () => importBookFromWeb(),
    },
    {
      label: t('libraryUi.importJson'),
      icon: 'pi pi-file-import',
      command: () => importBookFromJson(),
    },
    ...(canAiImport
      ? [{ label: t('libraryUi.aiImport'), icon: 'pi pi-sparkles', command: () => openAiImport() }]
      : []),
  ]);

  const filteredBooks = computed(() => {
    let books = booksStore.books;

    if (searchQuery.value.trim()) {
      const query = searchQuery.value.toLowerCase().trim();
      books = books.filter((book) => {
        const title = book.title.toLowerCase();
        const alternateTitles = book.alternateTitles?.join(' ').toLowerCase() || '';
        const author = book.author?.toLowerCase() || '';
        const description = book.description?.toLowerCase() || '';
        const tags = book.tags?.join(' ').toLowerCase() || '';
        return (
          title.includes(query) ||
          alternateTitles.includes(query) ||
          author.includes(query) ||
          description.includes(query) ||
          tags.includes(query)
        );
      });
    }

    const sortedBooks = [...books];
    const sortOption = sortOptions.value.find((opt) => opt.value === selectedSort.value);
    if (sortOption) {
      sortedBooks.sort(sortOption.sortFn);
    }

    return sortedBooks;
  });

  const loadAllBookCharCounts = async () => {
    const books = booksStore.books;
    const loadPromises = books.map((book) => loadBookCharCount(book));
    await Promise.all(loadPromises);
  };

  watch(
    () => booksStore.books.length,
    async () => {
      await loadAllBookCharCounts();
    },
    { immediate: true },
  );

  const getCoverUrl = (book: Novel): string =>
    CoverService.getCoverUrl(book, settingsStore.uiLocale);

  const { formatDate, formatWordCount } = useLibraryFormatting();

  const addBook = () => {
    selectedBook.value = null;
    showAddDialog.value = true;
    contextStore.clearContext();
  };

  const importBookFromWeb = () => {
    void router.push('/books/new/web');
  };

  const importBookFromJson = () => {
    fileInputRef.value?.click();
  };

  interface BookImportStats {
    successCount: number;
    errorCount: number;
    importedIds: string[];
    oldIdToNewId: Map<string, string>;
  }

  const importBookEntries = async (importedBooks: Novel[]): Promise<BookImportStats> => {
    const now = new Date();
    const stats: BookImportStats = {
      successCount: 0,
      errorCount: 0,
      importedIds: [],
      oldIdToNewId: new Map(),
    };

    for (const bookData of importedBooks) {
      if (!bookData.title || typeof bookData.title !== 'string') {
        stats.errorCount++;
        continue;
      }

      try {
        const newBook: Novel = {
          ...bookData,
          id: uuidv4(),
          createdAt: bookData.createdAt ? new Date(bookData.createdAt) : now,
          lastEdited: bookData.lastEdited ? new Date(bookData.lastEdited) : now,
        };

        await booksStore.addBook(newBook);
        stats.importedIds.push(newBook.id);

        if (bookData.id) stats.oldIdToNewId.set(bookData.id, newBook.id);
        if (newBook.cover) void coverHistoryStore.addCover(newBook.cover);

        stats.successCount++;
      } catch (error) {
        console.error('导入书籍时出错:', error);
        stats.errorCount++;
      }
    }

    return stats;
  };

  const importMemoriesForBooks = async (
    memoriesByBookId: Map<string, Memory[]>,
    oldIdToNewId: Map<string, string>,
  ): Promise<{ imported: number; failed: number }> => {
    let imported = 0;
    let failed = 0;
    for (const [oldBookId, memories] of memoriesByBookId) {
      const newBookId = oldIdToNewId.get(oldBookId);
      if (!newBookId) continue;
      for (const mem of memories) {
        try {
          await MemoryService.createMemoryWithId(newBookId, mem.id, mem.content, mem.summary, {
            createdAt: mem.createdAt,
            lastAccessedAt: mem.lastAccessedAt,
          });
          imported++;
        } catch (e) {
          console.error(`导入记忆 ${mem.id} 失败:`, e);
          failed++;
        }
      }
    }
    return { imported, failed };
  };

  const buildMemorySummary = (imported: number, failed: number): string => {
    if (imported > 0) {
      return t('libraryUi.memorySummary', {
        count: imported,
        errors: failed > 0 ? t('libraryUi.memoryFailures', { count: failed }) : '',
      });
    }
    if (failed > 0) return t('libraryUi.allMemoryFailed', { count: failed });
    return '';
  };

  const notifyImportResult = (
    stats: BookImportStats,
    memory: { imported: number; failed: number },
  ): void => {
    if (stats.successCount > 0) {
      const idsToDelete = [...stats.importedIds];
      const memSummary = buildMemorySummary(memory.imported, memory.failed);
      const errorSuffix =
        stats.errorCount > 0 ? t('libraryUi.bookFailures', { count: stats.errorCount }) : '';
      toast.add({
        severity: 'success',
        summary: t('libraryUi.importSuccess'),
        detail: t('libraryUi.importedSummary', {
          count: stats.successCount,
          memory: memSummary,
          errors: errorSuffix,
        }),
        life: 3000,
        onRevert: async () => {
          for (const id of idsToDelete) {
            await deleteLibraryBook(id);
          }
        },
      });
      return;
    }
    toast.add({
      severity: 'error',
      summary: t('libraryUi.importFailure'),
      detail: t('libraryUi.noBooksImported', {
        errors:
          stats.errorCount > 0 ? t('libraryUi.bookFailures', { count: stats.errorCount }) : '',
      }),
      life: 3000,
    });
  };

  const handleFileSelect = async (event: Event) => {
    const target = event.target as HTMLInputElement;
    const file = target.files?.[0];
    if (!file) return;

    try {
      const data = await SettingsService.readJsonFile(file);
      const { novels: importedBooks, memoriesByBookId } = SettingsService.parseBookImportData(data);

      const stats = await importBookEntries(importedBooks);
      const memory = await importMemoriesForBooks(memoriesByBookId, stats.oldIdToNewId);
      notifyImportResult(stats, memory);
    } catch (error) {
      toast.add({
        severity: 'error',
        summary: t('libraryUi.importFailure'),
        detail: localizedErrorMessage(error, settingsStore.uiLocale, 'libraryUi.unknownParse'),
        life: 5000,
      });
    }

    target.value = '';
  };

  let editingBookContextId: string | null = null;

  const clearEditBookContextIfOwned = () => {
    if (!editingBookContextId) return;
    const ownedBookId = editingBookContextId;
    editingBookContextId = null;
    if (
      contextStore.currentBookId === ownedBookId &&
      describeAppPage(router.currentRoute.value.path).kind === 'books'
    ) {
      contextStore.clearContext();
    }
  };

  watch(showEditDialog, (visible, prevVisible) => {
    if (prevVisible && !visible) {
      clearEditBookContextIfOwned();
    }
  });

  onUnmounted(() => {
    clearEditBookContextIfOwned();
  });

  const editBook = (book: Novel) => {
    selectedBook.value = { ...book };
    showEditDialog.value = true;
    editingBookContextId = book.id;
    contextStore.setContext({
      currentBookId: book.id,
      currentChapterId: null,
      hoveredParagraphId: null,
      selectedParagraphId: null,
    });
  };

  const deleteBook = (book: Novel) => {
    bookToDelete.value = book;
    deleteConfirmInput.value = '';
    showDeleteConfirm.value = true;
  };

  const isDeletingBook = ref(false);

  const confirmDeleteBook = async () => {
    if (!bookToDelete.value || isDeletingBook.value) return;

    const bookTitle = bookToDelete.value.title;
    if (!isConfirmationTextMatch(deleteConfirmInput.value, bookTitle)) {
      toast.add({
        severity: 'error',
        summary: t('libraryUi.titleMismatch'),
        detail: t('libraryUi.titleMismatchHint'),
        life: 3000,
      });
      return;
    }

    isDeletingBook.value = true;
    try {
      const bookToRestore = cloneDeep(bookToDelete.value);
      const deleted = await deleteLibraryBook(bookToDelete.value.id);

      showDeleteConfirm.value = false;
      deleteConfirmInput.value = '';
      bookToDelete.value = null;
      // 书已经不在书库里（别处先删掉了）：没有删除可言，也没有可撤销的内容
      if (!deleted.ok) return;

      toast.add({
        severity: 'success',
        summary: t('libraryUi.deleteSuccess'),
        detail: t('libraryUi.deletedBook', { title: bookTitle }),
        life: 3000,
        onRevert: async () => {
          await restoreDeletedBook(bookToRestore);
        },
      });
    } finally {
      isDeletingBook.value = false;
    }
  };

  const cancelDeleteBook = () => {
    showDeleteConfirm.value = false;
    deleteConfirmInput.value = '';
    bookToDelete.value = null;
  };

  const copyBookTitle = async () => {
    if (!bookToDelete.value) return;

    const title = bookToDelete.value.title;

    try {
      await navigator.clipboard.writeText(title);
      deleteConfirmInput.value = title;
      toast.add({
        severity: 'success',
        summary: t('libraryUi.copied'),
        detail: t('libraryUi.copiedTitle'),
        life: 2000,
      });
    } catch {
      deleteConfirmInput.value = title;
      toast.add({
        severity: 'info',
        summary: t('libraryUi.filled'),
        detail: t('libraryUi.filledTitle'),
        life: 2000,
      });
    }
  };

  const isDeleteDisabled = computed(() => {
    if (!bookToDelete.value) return true;
    return !isConfirmationTextMatch(deleteConfirmInput.value, bookToDelete.value.title);
  });

  const toggleStar = async (book: Novel) => {
    const isStarred = book.starred || false;
    if (!(await setBookStarred(book.id, !isStarred))) return;
    toast.add({
      severity: 'success',
      summary: isStarred ? t('libraryUi.favoriteRemoved') : t('libraryUi.favoriteAdded'),
      detail: t(isStarred ? 'libraryUi.bookUnfavorited' : 'libraryUi.bookFavorited', {
        title: book.title,
      }),
      life: 2000,
    });
  };

  const navigateToBookDetails = (book: Novel) => {
    void router.push(`/books/${book.id}`);
  };

  const saveNewBook = createSaveNewBookHandler({
    getUiLocale: () => settingsStore.uiLocale,
    coverHistoryStore,
    toast,
    onAfterImport: () => {
      showAddDialog.value = false;
    },
  });

  const saveEditedBook = async (formData: Partial<Novel>): Promise<void> => {
    if (!selectedBook.value) return;
    // 表单打开时拿到的是书的副本；写入与撤销以书库里的这本书为准
    const book = booksStore.getBookById(selectedBook.value.id) ?? selectedBook.value;
    const saved = await saveBookFormChanges(book, formData);
    if (!saved.ok) {
      toast.add({
        severity: 'error',
        summary: t('bookDialogUi.saveFailed'),
        detail: t(bookFormIssueKey(saved.reason)),
        life: 3000,
      });
      return;
    }
    showEditDialog.value = false;
    selectedBook.value = null;
    toast.add({
      severity: 'success',
      summary: t('libraryUi.updateSuccess'),
      detail: t('libraryUi.updatedBook', { title: saved.title }),
      life: 3000,
      onRevert: saved.revert,
    });
  };

  const handleSave = async (formData: Partial<Novel>) => {
    if (showAddDialog.value) {
      await saveNewBook(formData);
    } else if (showEditDialog.value && selectedBook.value) {
      await saveEditedBook(formData);
    }
  };

  return {
    booksStore,
    // dialogs
    showAddDialog,
    showEditDialog,
    selectedBook,
    showDeleteConfirm,
    deleteConfirmInput,
    bookToDelete,
    isDeletingBook,
    isDeleteDisabled,
    // refs
    fileInputRef,
    sortMenuRef,
    // data
    searchQuery,
    sortOptions,
    selectedSort,
    sortMenuItems,
    addBookMenuItems,
    filteredBooks,
    // helpers
    formatWordCount,
    getTotalChapters,
    getTotalWords,
    isLoadingCharCount,
    getCoverUrl,
    formatDate,
    // actions
    addBook,
    importBookFromWeb,
    importBookFromJson,
    canAiImport,
    openAiImport,
    handleFileSelect,
    editBook,
    deleteBook,
    confirmDeleteBook,
    cancelDeleteBook,
    copyBookTitle,
    toggleStar,
    navigateToBookDetails,
    handleSave,
    // 书架检查更新
    ...updateCheck,
  };
}
