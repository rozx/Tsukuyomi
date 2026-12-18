import type { AppLocale } from 'src/models/locale';
import type { Volume } from 'src/models/novel';
import type { CatalogSortOrder } from 'src/stores/book-details';
import { translateText } from 'src/i18n/translate';
import type { MenuItem } from 'primevue/menuitem';

export interface ChapterLoadingState {
  isLoadingChapterContent?: boolean;
  selectedChapterId: string | null;
}

export const isSelectedChapterLoading = (
  state: ChapterLoadingState,
  chapterId: string,
): boolean => {
  return Boolean(state.isLoadingChapterContent && state.selectedChapterId === chapterId);
};

export const canNavigateToChapter = (state: ChapterLoadingState, chapterId: string): boolean => {
  return !isSelectedChapterLoading(state, chapterId);
};

/**
 * 按目录排序方向生成展示用的卷与章节数组，不修改底层存储顺序。
 */
export const sortCatalogVolumes = (
  volumes: readonly Volume[],
  order: CatalogSortOrder,
): Volume[] => {
  if (order !== 'desc') return [...volumes];
  return [...volumes].reverse().map((volume) => ({
    ...volume,
    chapters: volume.chapters ? [...volume.chapters].reverse() : volume.chapters,
  }));
};

/**
 * 构建 ⋮ 动作菜单「编辑卷 / 删除卷」两项。被 VolumesListTablet 与 BooksPageTablet
 * 复用，避免重复样板（两处仅是 command 回调实现不同）。
 */
export const buildVolumeActionMenuItems = (
  handlers: {
    onEdit: () => void;
    onDelete: () => void;
  },
  locale: AppLocale = 'zh-CN',
): MenuItem[] => [
  {
    label: translateText(locale, 'libraryUi.editVolume'),
    icon: 'pi pi-pencil',
    command: handlers.onEdit,
  },
  {
    label: translateText(locale, 'libraryUi.deleteVolume'),
    icon: 'pi pi-trash',
    class: 'p-menuitem-danger',
    command: handlers.onDelete,
  },
];

/**
 * 构建 ⋮ 动作菜单「编辑章节 / 上移 / 下移 / 删除章节」四项。被 VolumesListTablet
 * 与 BooksPageTablet 复用。
 */
export const buildChapterActionMenuItems = (
  handlers: {
    canMoveUp: boolean;
    canMoveDown: boolean;
    onEdit: () => void;
    onMoveUp: () => void;
    onMoveDown: () => void;
    onDelete: () => void;
  },
  locale: AppLocale = 'zh-CN',
): MenuItem[] => [
  {
    label: translateText(locale, 'libraryUi.editChapters'),
    icon: 'pi pi-pencil',
    command: handlers.onEdit,
  },
  {
    label: translateText(locale, 'libraryUi.moveUp'),
    icon: 'pi pi-arrow-up',
    disabled: !handlers.canMoveUp,
    command: handlers.onMoveUp,
  },
  {
    label: translateText(locale, 'libraryUi.moveDown'),
    icon: 'pi pi-arrow-down',
    disabled: !handlers.canMoveDown,
    command: handlers.onMoveDown,
  },
  { separator: true },
  {
    label: translateText(locale, 'libraryUi.deleteChapter'),
    icon: 'pi pi-trash',
    class: 'p-menuitem-danger',
    command: handlers.onDelete,
  },
];
