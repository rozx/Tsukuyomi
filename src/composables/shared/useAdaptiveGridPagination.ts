import { computed, ref, watch, type ComputedRef, type Ref } from 'vue';

const PIXEL_TRACK_RE = /^\d+(?:\.\d+)?px$/;
const DEFAULT_MIN_ROWS_PER_PAGE = 2;

export interface GridPaginationPreset {
  /** 与 CSS `repeat(auto-fill, minmax(minCardWidth, 1fr))` 对应的最小列宽（px） */
  minCardWidth: number;
  /** CSS `gap` 无法读取时的默认间距（px） */
  defaultGap: number;
  /** 用于高视口补齐可视行数的固定卡片基准行高（px，常量以保持单调无震荡） */
  estimatedRowHeight: number;
  /** 默认单页基准条数（无法测量容器时的回退值与第一档下限） */
  basePageSize: number;
  /** 可选的分页下拉档位基准，将按当前列数分别向上对齐为整行倍数 */
  basePageSizeOptions?: readonly number[];
  /** 每页最少展示的整行数 */
  minRows?: number;
}

/** 桌面书库页（`.library-grid`: `minmax(170px, 1fr)`, `gap: 0.75rem`） */
export const LIBRARY_GRID_PAGINATION_CONFIG: GridPaginationPreset = {
  minCardWidth: 170,
  defaultGap: 12,
  estimatedRowHeight: 440,
  basePageSize: 20,
  minRows: 2,
};

/** 设定笔记三面板（`.panel-grid`: `minmax(300px, 1fr)`, `gap: 1rem`） */
export const NOTE_PANEL_GRID_PAGINATION_CONFIG: GridPaginationPreset = {
  minCardWidth: 300,
  defaultGap: 16,
  estimatedRowHeight: 200,
  basePageSize: 96,
  basePageSizeOptions: [96, 144, 192, 288],
  minRows: 2,
};

export interface AlignedPageSizeOptions {
  columns: number;
  minPageSize: number;
  viewportHeight?: number;
  rowGap?: number;
  minRows?: number;
  estimatedRowHeight?: number;
}

export interface AdaptivePageSizeOptionsInput {
  columns: number;
  baseOptions: readonly number[];
  viewportHeight?: number;
  rowGap?: number;
  minRows?: number;
  estimatedRowHeight?: number;
}

export interface UseAdaptiveGridPaginationOptions {
  preset: GridPaginationPreset;
  totalItems: () => number;
  resetSources?: () => unknown[];
}

export interface UseAdaptiveGridPaginationReturn {
  gridRef: Ref<HTMLElement | null>;
  pageSize: ComputedRef<number>;
  rowsPerPageOptions: ComputedRef<number[]>;
  hasMultiplePages: ComputedRef<boolean>;
  first: Ref<number>;
  onUpdateRows: (rows: number) => void;
}

interface MeasuredGridLayout {
  columns: number;
  viewportHeight: number;
  rowGap: number;
}

/**
 * 解析浏览器 `getComputedStyle(el).gridTemplateColumns` 返回的展开像素轨道列表。
 * 仅当所有轨道均为正像素值时返回列数；对 `"none"`、`repeat(...)`、空串或含 `0px` 返回 null。
 */
export function parseGridTrackCount(gridTemplateColumns: string): number | null {
  const trimmed = gridTemplateColumns.trim();
  if (!trimmed) return null;

  const tracks = trimmed.split(/\s+/);
  if (tracks.length === 0) return null;

  for (const track of tracks) {
    if (!PIXEL_TRACK_RE.test(track)) return null;
    if (Number.parseFloat(track) <= 0) return null;
  }

  return tracks.length;
}

/**
 * 按 CSS Grid `repeat(auto-fill, minmax(minCardWidth, 1fr))` 规范计算容器可容纳列数。
 * 宽度无效（<= 0 或非有限数）时返回 0。
 */
export function calculateGridColumns(
  containerWidth: number,
  minCardWidth: number,
  columnGap: number,
): number {
  if (!Number.isFinite(containerWidth) || containerWidth <= 0) return 0;
  const safeMinCard = Math.max(1, Number.isFinite(minCardWidth) ? minCardWidth : 1);
  const safeGap = Math.max(0, Number.isFinite(columnGap) ? columnGap : 0);
  return Math.max(1, Math.floor((containerWidth + safeGap) / (safeMinCard + safeGap)));
}

/**
 * 计算严格为当前列数整倍数的每页条数：
 * - 始终满足 `pageSize % columns === 0`，避免非末页最后一行出现空缺却换页
 * - 至少容纳 `minPageSize` 条且不少于 `minRows` 行
 * - 在高视口（如 4K 或竖屏桌面）下按固定基准行高补足可视行数，且行数随列数单调非增，避免滚动条震荡
 */
export function calculateAlignedPageSize(options: AlignedPageSizeOptions): number {
  const {
    columns,
    minPageSize,
    viewportHeight = 0,
    rowGap = 0,
    minRows = DEFAULT_MIN_ROWS_PER_PAGE,
    estimatedRowHeight = 200,
  } = options;

  const safeMinItems = Math.max(1, Number.isFinite(minPageSize) ? Math.floor(minPageSize) : 1);
  if (!Number.isFinite(columns) || columns < 1) {
    return safeMinItems;
  }

  const cols = Math.floor(columns);
  const safeMinRows = Math.max(
    1,
    Number.isFinite(minRows) ? Math.floor(minRows) : DEFAULT_MIN_ROWS_PER_PAGE,
  );
  const rowsForMinItems = Math.ceil(safeMinItems / cols);

  let rowsForViewport = 0;
  if (Number.isFinite(viewportHeight) && viewportHeight > 0) {
    const safeGap = Math.max(0, Number.isFinite(rowGap) ? rowGap : 0);
    const safeRowHeight = Math.max(
      1,
      Number.isFinite(estimatedRowHeight) ? estimatedRowHeight : 200,
    );
    rowsForViewport = Math.ceil((viewportHeight + safeGap) / (safeRowHeight + safeGap));
  }

  const rowCount = Math.max(safeMinRows, rowsForMinItems, rowsForViewport);
  return rowCount * cols;
}

/**
 * 将一组基准每页条数选项按当前列数分别对齐为整行倍数并去重保序。
 */
export function calculateAdaptivePageSizeOptions(input: AdaptivePageSizeOptionsInput): number[] {
  const { columns, baseOptions, viewportHeight, rowGap, minRows, estimatedRowHeight } = input;
  if (baseOptions.length === 0) return [];
  if (!Number.isFinite(columns) || columns < 1) {
    return [...baseOptions];
  }

  const seen = new Set<number>();
  const result: number[] = [];
  for (const target of baseOptions) {
    const aligned = calculateAlignedPageSize({
      columns,
      minPageSize: target,
      ...(viewportHeight !== undefined ? { viewportHeight } : {}),
      ...(rowGap !== undefined ? { rowGap } : {}),
      ...(minRows !== undefined ? { minRows } : {}),
      ...(estimatedRowHeight !== undefined ? { estimatedRowHeight } : {}),
    });
    if (!seen.has(aligned)) {
      seen.add(aligned);
      result.push(aligned);
    }
  }
  return result;
}

/**
 * 将当前分页起始索引 `first` 对齐到 `pageSize` 的合法整页边界，并在总数缩小时自动回退到末页。
 */
export function alignPageFirst(currentFirst: number, totalItems: number, pageSize: number): number {
  if (!Number.isFinite(totalItems) || totalItems <= 0) return 0;
  if (!Number.isFinite(pageSize) || pageSize <= 0) return 0;
  const safeFirst = Number.isFinite(currentFirst) ? currentFirst : 0;
  const clampedFirst = Math.max(0, Math.min(Math.floor(safeFirst), Math.floor(totalItems) - 1));
  return Math.floor(clampedFirst / pageSize) * pageSize;
}

function parseCssPixels(value: string | undefined, fallback: number): number {
  if (!value) return fallback;
  const parsed = Number.parseFloat(value);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
}

function measureGridLayout(
  gridEl: HTMLElement,
  preset: GridPaginationPreset,
): MeasuredGridLayout | null {
  const width = gridEl.clientWidth || gridEl.getBoundingClientRect().width;
  if (!Number.isFinite(width) || width <= 0) return null;

  const gridStyle = window.getComputedStyle(gridEl);
  const columnGap = parseCssPixels(gridStyle.columnGap, preset.defaultGap);
  const rowGap = parseCssPixels(gridStyle.rowGap, preset.defaultGap);

  const columns =
    parseGridTrackCount(gridStyle.gridTemplateColumns) ??
    calculateGridColumns(width, preset.minCardWidth, columnGap);
  if (columns < 1) return null;

  let viewportHeight = 0;
  const scrollContainer = gridEl.closest<HTMLElement>('.p-dataview-content');
  if (scrollContainer) {
    const containerStyle = window.getComputedStyle(scrollContainer);
    const paddingY =
      parseCssPixels(containerStyle.paddingTop, 0) +
      parseCssPixels(containerStyle.paddingBottom, 0);
    const rawHeight =
      scrollContainer.clientHeight || scrollContainer.getBoundingClientRect().height;
    if (Number.isFinite(rawHeight) && rawHeight > 0) {
      viewportHeight = Math.max(0, rawHeight - paddingY);
    }
  }

  return { columns, viewportHeight, rowGap };
}

/**
 * 多列 CSS Grid + PrimeVue DataView 通用整行自适应分页 composable。
 * 供桌面书库页与设定笔记三面板（术语 / 角色 / 记忆）共享：
 * - 实时监听网格与滚动容器尺寸变化，动态算出整行对齐的每页条数与下拉选项
 * - 自动对齐 `first` 页首索引，避免窗口缩放、筛选或删除末页条目后出现错页或空白页
 */
export function useAdaptiveGridPagination(
  options: UseAdaptiveGridPaginationOptions,
): UseAdaptiveGridPaginationReturn {
  const { preset } = options;
  const baseOptions = preset.basePageSizeOptions?.length
    ? preset.basePageSizeOptions
    : [preset.basePageSize];

  const gridRef = ref<HTMLElement | null>(null);
  const measuredLayout = ref<MeasuredGridLayout | null>(null);
  const selectedOptionIndex = ref(0);
  const first = ref(0);

  const rowsPerPageOptions = computed(() => {
    const layout = measuredLayout.value;
    if (!layout) return [...baseOptions];
    return calculateAdaptivePageSizeOptions({
      columns: layout.columns,
      baseOptions,
      viewportHeight: layout.viewportHeight,
      rowGap: layout.rowGap,
      estimatedRowHeight: preset.estimatedRowHeight,
      ...(preset.minRows !== undefined ? { minRows: preset.minRows } : {}),
    });
  });

  const pageSize = computed(() => {
    const opts = rowsPerPageOptions.value;
    const clampedIndex = Math.min(selectedOptionIndex.value, Math.max(0, opts.length - 1));
    return opts[clampedIndex] ?? preset.basePageSize;
  });

  /** 总条数超过最小档位单页容量时显示分页器；切到更大档位后仍保留分页器以便切回 */
  const hasMultiplePages = computed(() => {
    const minPageSize = rowsPerPageOptions.value[0] ?? preset.basePageSize;
    return options.totalItems() > minPageSize;
  });

  const syncAlignedFirst = () => {
    const aligned = alignPageFirst(first.value, options.totalItems(), pageSize.value);
    if (aligned !== first.value) {
      first.value = aligned;
    }
  };

  const onUpdateRows = (rows: number) => {
    const idx = rowsPerPageOptions.value.indexOf(rows);
    if (idx !== -1) {
      selectedOptionIndex.value = idx;
    }
    syncAlignedFirst();
  };

  const updateFromElement = (gridEl: HTMLElement) => {
    const next = measureGridLayout(gridEl, preset);
    if (!next) return;
    const prev = measuredLayout.value;
    if (
      prev &&
      prev.columns === next.columns &&
      prev.viewportHeight === next.viewportHeight &&
      prev.rowGap === next.rowGap
    ) {
      return;
    }
    measuredLayout.value = next;
    syncAlignedFirst();
  };

  watch(
    gridRef,
    (gridEl, _prev, onCleanup) => {
      if (!gridEl) return;

      updateFromElement(gridEl);

      if (typeof ResizeObserver !== 'undefined') {
        const observer = new ResizeObserver(() => {
          updateFromElement(gridEl);
        });
        observer.observe(gridEl);
        const scrollContainer = gridEl.closest<HTMLElement>('.p-dataview-content');
        if (scrollContainer && scrollContainer !== gridEl) {
          observer.observe(scrollContainer);
        }
        onCleanup(() => {
          observer.disconnect();
        });
        return;
      }

      if (typeof window !== 'undefined') {
        const handleResize = () => updateFromElement(gridEl);
        window.addEventListener('resize', handleResize);
        onCleanup(() => {
          window.removeEventListener('resize', handleResize);
        });
      }
    },
    { flush: 'post' },
  );

  watch([pageSize, options.totalItems], syncAlignedFirst);

  if (options.resetSources) {
    watch(options.resetSources, () => {
      first.value = 0;
    });
  }

  return {
    gridRef,
    pageSize,
    rowsPerPageOptions,
    hasMultiplePages,
    first,
    onUpdateRows,
  };
}
