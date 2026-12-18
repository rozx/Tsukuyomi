import { describe, expect, it } from 'vitest';
import type { Chapter, Volume } from 'src/models/novel';
import {
  isSelectedChapterLoading,
  canNavigateToChapter,
  sortCatalogVolumes,
} from 'src/components/novel/volumes-list-utils';

const makeChapter = (id: string): Chapter => ({
  id,
  title: { original: id, translation: { id: `t-${id}`, translation: '', aiModelId: '' } },
  createdAt: new Date(0),
  lastEdited: new Date(0),
});

const makeVolume = (id: string, chapters?: Chapter[]): Volume => ({
  id,
  title: { original: id, translation: { id: `vt-${id}`, translation: '', aiModelId: '' } },
  chapters,
});

describe('volumes-list-utils', () => {
  it('加载中时仅选中章节返回 true（用于 spinner 与 loading 样式）', () => {
    const state = {
      isLoadingChapterContent: true,
      selectedChapterId: 'chapter-1',
    };

    expect(isSelectedChapterLoading(state, 'chapter-1')).toBe(true);
    expect(isSelectedChapterLoading(state, 'chapter-2')).toBe(false);
  });

  it('加载中时应阻止选中章节导航', () => {
    const state = {
      isLoadingChapterContent: true,
      selectedChapterId: 'chapter-1',
    };

    expect(canNavigateToChapter(state, 'chapter-1')).toBe(false);
  });

  it('其他章节保持可交互（可导航）', () => {
    const state = {
      isLoadingChapterContent: true,
      selectedChapterId: 'chapter-1',
    };

    expect(canNavigateToChapter(state, 'chapter-2')).toBe(true);
  });

  describe('sortCatalogVolumes', () => {
    it('正序返回原顺序的新数组且不修改原数据', () => {
      const original = [
        makeVolume('v1', [makeChapter('c1'), makeChapter('c2')]),
        makeVolume('v2', [makeChapter('c3')]),
      ];
      const result = sortCatalogVolumes(original, 'asc');

      expect(result.map((v) => v.id)).toEqual(['v1', 'v2']);
      expect(result[0]!.chapters?.map((c) => c.id)).toEqual(['c1', 'c2']);
      expect(result).not.toBe(original);
    });

    it('倒序同时反转卷与每卷章节且不修改原数据', () => {
      const v1Chapters = [makeChapter('c1'), makeChapter('c2')];
      const v2Chapters = [makeChapter('c3'), makeChapter('c4')];
      const original = [makeVolume('v1', v1Chapters), makeVolume('v2', v2Chapters)];

      const result = sortCatalogVolumes(original, 'desc');

      expect(result.map((v) => v.id)).toEqual(['v2', 'v1']);
      expect(result[0]!.chapters?.map((c) => c.id)).toEqual(['c4', 'c3']);
      expect(result[1]!.chapters?.map((c) => c.id)).toEqual(['c2', 'c1']);

      // 原数据保持不变
      expect(original.map((v) => v.id)).toEqual(['v1', 'v2']);
      expect(original[0]!.chapters?.map((c) => c.id)).toEqual(['c1', 'c2']);
      expect(original[1]!.chapters?.map((c) => c.id)).toEqual(['c3', 'c4']);
    });

    it('安全处理空卷列表与 chapters 为 undefined 的卷', () => {
      expect(sortCatalogVolumes([], 'desc')).toEqual([]);
      const result = sortCatalogVolumes([makeVolume('v1', undefined), makeVolume('v2', [])], 'desc');
      expect(result.map((v) => v.id)).toEqual(['v2', 'v1']);
      expect(result[0]!.chapters).toEqual([]);
      expect(result[1]!.chapters).toBeUndefined();
    });
  });
});
