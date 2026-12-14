import { describe, expect, it } from 'vitest';
import {
  LIBRARY_GRID_PAGINATION_CONFIG,
  NOTE_PANEL_GRID_PAGINATION_CONFIG,
  alignPageFirst,
  calculateAdaptivePageSizeOptions,
  calculateAlignedPageSize,
  calculateGridColumns,
  parseGridTrackCount,
} from '../composables/shared/useAdaptiveGridPagination';

describe('parseGridTrackCount', () => {
  it('解析浏览器展开后的纯像素轨道列表', () => {
    expect(parseGridTrackCount('180px 180px 180px 180px')).toBe(4);
    expect(parseGridTrackCount('181.25px 181.25px 181.25px')).toBe(3);
    expect(parseGridTrackCount('  200px  ')).toBe(1);
  });

  it('未展开表达式、none、空串或含 0px 轨道时返回 null', () => {
    expect(parseGridTrackCount('')).toBeNull();
    expect(parseGridTrackCount('none')).toBeNull();
    expect(parseGridTrackCount('repeat(auto-fill, minmax(170px, 1fr))')).toBeNull();
    expect(parseGridTrackCount('0px')).toBeNull();
    expect(parseGridTrackCount('180px 0px')).toBeNull();
    expect(parseGridTrackCount('1fr 1fr')).toBeNull();
  });
});

describe('calculateGridColumns', () => {
  it('按 CSS Grid auto-fill 精确边界计算列数（书库 170px + 12px）', () => {
    const { minCardWidth, defaultGap } = LIBRARY_GRID_PAGINATION_CONFIG;
    // 2 列需 170*2 + 12 = 352px；12 列需 170*12 + 12*11 = 2172px
    expect(calculateGridColumns(169, minCardWidth, defaultGap)).toBe(1);
    expect(calculateGridColumns(170, minCardWidth, defaultGap)).toBe(1);
    expect(calculateGridColumns(351, minCardWidth, defaultGap)).toBe(1);
    expect(calculateGridColumns(352, minCardWidth, defaultGap)).toBe(2);
    expect(calculateGridColumns(2171, minCardWidth, defaultGap)).toBe(11);
    expect(calculateGridColumns(2172, minCardWidth, defaultGap)).toBe(12);
  });

  it('按 CSS Grid auto-fill 精确边界计算列数（设定面板 300px + 16px）', () => {
    const { minCardWidth, defaultGap } = NOTE_PANEL_GRID_PAGINATION_CONFIG;
    // 2 列需 300*2 + 16 = 616px；5 列需 1564px；7 列需 2196px
    expect(calculateGridColumns(615, minCardWidth, defaultGap)).toBe(1);
    expect(calculateGridColumns(616, minCardWidth, defaultGap)).toBe(2);
    expect(calculateGridColumns(1600, minCardWidth, defaultGap)).toBe(5);
    expect(calculateGridColumns(2240, minCardWidth, defaultGap)).toBe(7);
  });

  it('无效宽度返回 0', () => {
    expect(calculateGridColumns(0, 170, 12)).toBe(0);
    expect(calculateGridColumns(-100, 170, 12)).toBe(0);
    expect(calculateGridColumns(Number.NaN, 170, 12)).toBe(0);
  });
});

describe('calculateAlignedPageSize', () => {
  it('书库预设在 1 到 20 列下每页条数恒为列数整倍数，且不低于默认下限与最少两行', () => {
    const { basePageSize, defaultGap, estimatedRowHeight, minRows } =
      LIBRARY_GRID_PAGINATION_CONFIG;
    for (let cols = 1; cols <= 20; cols++) {
      const pageSize = calculateAlignedPageSize({
        columns: cols,
        minPageSize: basePageSize,
        rowGap: defaultGap,
        estimatedRowHeight,
        minRows: minRows ?? 2,
      });
      expect(pageSize % cols).toBe(0);
      expect(pageSize).toBeGreaterThanOrEqual(basePageSize);
      expect(pageSize / cols).toBeGreaterThanOrEqual(2);
    }
  });

  it('具体常见列数返回整行容量', () => {
    const calc = (columns: number, viewportHeight = 0) =>
      calculateAlignedPageSize({
        columns,
        minPageSize: LIBRARY_GRID_PAGINATION_CONFIG.basePageSize,
        viewportHeight,
        rowGap: LIBRARY_GRID_PAGINATION_CONFIG.defaultGap,
        estimatedRowHeight: LIBRARY_GRID_PAGINATION_CONFIG.estimatedRowHeight,
      });
    expect(calc(4)).toBe(20); // 5 行
    expect(calc(5)).toBe(20); // 4 行
    expect(calc(6)).toBe(24); // 4 行
    expect(calc(7)).toBe(21); // 3 行
    expect(calc(8)).toBe(24); // 3 行
    expect(calc(9)).toBe(27); // 3 行
    expect(calc(10)).toBe(20); // 2 行
    expect(calc(11)).toBe(22); // 2 行
    expect(calc(12)).toBe(24); // 2 行
    // 4K 高屏与竖屏大屏按可视行数补齐
    expect(calc(19, 1780)).toBe(76);
    expect(calc(6, 2180)).toBe(30);
    expect(calc(6, 400)).toBe(24);
  });

  it('固定视口高度下，每页行数随列数单调非增，避免临界宽度滚动条震荡', () => {
    for (const viewportHeight of [0, 540, 850, 1200, 1780]) {
      let prevRows = Number.POSITIVE_INFINITY;
      for (let cols = 1; cols <= 24; cols++) {
        const rows =
          calculateAlignedPageSize({
            columns: cols,
            minPageSize: LIBRARY_GRID_PAGINATION_CONFIG.basePageSize,
            viewportHeight,
            rowGap: LIBRARY_GRID_PAGINATION_CONFIG.defaultGap,
            estimatedRowHeight: LIBRARY_GRID_PAGINATION_CONFIG.estimatedRowHeight,
          }) / cols;
        expect(rows).toBeLessThanOrEqual(prevRows);
        prevRows = rows;
      }
    }
  });

  it('非法列数回退到基准每页条数', () => {
    expect(calculateAlignedPageSize({ columns: 0, minPageSize: 20 })).toBe(20);
    expect(calculateAlignedPageSize({ columns: -3, minPageSize: 96 })).toBe(96);
    expect(calculateAlignedPageSize({ columns: Number.NaN, minPageSize: 20 })).toBe(20);
  });
});

describe('calculateAdaptivePageSizeOptions', () => {
  const baseOptions = NOTE_PANEL_GRID_PAGINATION_CONFIG.basePageSizeOptions!;

  it('对常见列数将设定面板档位对齐为整行倍数且无重复', () => {
    // 4/6/8 列原本就整除 96/144/192/288
    expect(calculateAdaptivePageSizeOptions({ columns: 4, baseOptions })).toEqual([
      96, 144, 192, 288,
    ]);
    expect(calculateAdaptivePageSizeOptions({ columns: 6, baseOptions })).toEqual([
      96, 144, 192, 288,
    ]);
    // 5 列（1080p）与 7 列（1440p）原先全不整除，现对齐为整行倍数
    expect(calculateAdaptivePageSizeOptions({ columns: 5, baseOptions })).toEqual([
      100, 145, 195, 290,
    ]);
    expect(calculateAdaptivePageSizeOptions({ columns: 7, baseOptions })).toEqual([
      98, 147, 196, 294,
    ]);
    expect(calculateAdaptivePageSizeOptions({ columns: 10, baseOptions })).toEqual([
      100, 150, 200, 290,
    ]);
    expect(calculateAdaptivePageSizeOptions({ columns: 11, baseOptions })).toEqual([
      99, 154, 198, 297,
    ]);

    for (let cols = 1; cols <= 16; cols++) {
      const aligned = calculateAdaptivePageSizeOptions({ columns: cols, baseOptions });
      expect(aligned.length).toBeGreaterThan(0);
      for (const size of aligned) {
        expect(size % cols).toBe(0);
      }
      expect(new Set(aligned).size).toBe(aligned.length);
    }
  });

  it('未测量到有效列数时返回基准选项副本', () => {
    expect(calculateAdaptivePageSizeOptions({ columns: 0, baseOptions })).toEqual([
      96, 144, 192, 288,
    ]);
    expect(calculateAdaptivePageSizeOptions({ columns: 5, baseOptions: [] })).toEqual([]);
  });
});

describe('alignPageFirst', () => {
  it('将当前页首索引对齐到新页大小的合法整页边界', () => {
    expect(alignPageFirst(0, 21, 24)).toBe(0);
    expect(alignPageFirst(20, 21, 24)).toBe(0);
    expect(alignPageFirst(20, 25, 24)).toBe(0);
    expect(alignPageFirst(40, 60, 24)).toBe(24);
    expect(alignPageFirst(48, 48, 24)).toBe(24);
    expect(alignPageFirst(24, 5, 24)).toBe(0);
    expect(alignPageFirst(24, 0, 24)).toBe(0);
    expect(alignPageFirst(-10, 30, 24)).toBe(0);
    expect(alignPageFirst(10, 30, 0)).toBe(0);
  });
});
