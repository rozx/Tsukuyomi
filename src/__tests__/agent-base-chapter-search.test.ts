import './setup';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  checkChapterSearchAvailability,
  queryRelevantChapters,
  resolveChapterSearchLimit,
} from 'src/services/agent-base/chapters/chapter-search';
import {
  ChapterEmbeddingService,
  createChapterDiagnostics,
} from 'src/services/chapter-embedding-service';
import { EmbeddingService } from 'src/services/embedding-service';
import { useSettingsStore } from 'src/stores/settings';
import { setPlatformOverride } from 'src/utils/platform';

/**
 * 按语义找章节：能不能用（本地嵌入是否开启、模型是否就绪）与条数上限只在基底判断一次，
 * 站内的 query_chapter 与外部 Agent 的 search_chapters 共用。
 */

describe('基底 · 按语义找章节', () => {
  beforeEach(() => {
    useSettingsStore().settings.enableLocalEmbedding = true;
  });

  afterEach(() => {
    setPlatformOverride(null);
    vi.restoreAllMocks();
  });

  it('用户没有开启本地嵌入时不可用，不去查模型状态', () => {
    useSettingsStore().settings.enableLocalEmbedding = false;
    const isReady = vi.spyOn(EmbeddingService, 'isReady').mockReturnValue(true);
    expect(checkChapterSearchAvailability()).toEqual({
      available: false,
      reason: 'user_disabled',
    });
    expect(isReady).not.toHaveBeenCalled();
  });

  it('手机上不可用，即使设置里开着', () => {
    setPlatformOverride({ is: { mobile: true } });
    vi.spyOn(EmbeddingService, 'isReady').mockReturnValue(true);
    expect(checkChapterSearchAvailability()).toEqual({
      available: false,
      reason: 'mobile_device',
    });
  });

  it('模型还没就绪时不可用，并给出当前状态', () => {
    vi.spyOn(EmbeddingService, 'isReady').mockReturnValue(false);
    vi.spyOn(EmbeddingService, 'getStatus').mockReturnValue('loading');
    expect(checkChapterSearchAvailability()).toEqual({
      available: false,
      reason: 'not_ready',
      status: 'loading',
    });
  });

  it('开启且模型就绪时可用', () => {
    vi.spyOn(EmbeddingService, 'isReady').mockReturnValue(true);
    expect(checkChapterSearchAvailability()).toEqual({ available: true });
  });

  it('条数：缺省或不合法时用默认值，限制在 1 到上限之间并取整', () => {
    expect(resolveChapterSearchLimit(undefined)).toBe(5);
    expect(resolveChapterSearchLimit('abc')).toBe(5);
    expect(resolveChapterSearchLimit(-3)).toBe(5);
    expect(resolveChapterSearchLimit(0)).toBe(1);
    expect(resolveChapterSearchLimit(3)).toBe(3);
    expect(resolveChapterSearchLimit(8.9)).toBe(8);
    expect(resolveChapterSearchLimit(500)).toBe(20);
    // 默认值与上限可由调用方指定
    expect(resolveChapterSearchLimit(undefined, { defaultLimit: 8 })).toBe(8);
    expect(resolveChapterSearchLimit(500, { maxLimit: 10 })).toBe(10);
  });

  it('查询：带上限制后的条数与目标语言，原样返回匹配的章节', async () => {
    const matches = [{ chapter_id: 'c2', title: '第2話', score: 0.8, preview: '塔…' }];
    const query = vi
      .spyOn(ChapterEmbeddingService, 'queryChapters')
      .mockImplementation((...args) => {
        args[4]?.report?.({
          ...createChapterDiagnostics(),
          candidateCount: 1,
          fallbackReason: 'disabled',
        });
        return Promise.resolve(matches);
      });

    expect(await queryRelevantChapters('book', '去高塔的那一章', 'zh-TW', { limit: 99 })).toEqual({
      matches,
      diagnostics: expect.objectContaining({ candidateCount: 1, fallbackReason: 'disabled' }),
    });
    expect(query).toHaveBeenCalledWith(
      'book',
      '去高塔的那一章',
      20,
      'zh-TW',
      expect.objectContaining({ report: expect.any(Function) }),
    );

    await queryRelevantChapters('book', '月光石', 'zh-CN');
    expect(query).toHaveBeenLastCalledWith(
      'book',
      '月光石',
      5,
      'zh-CN',
      expect.objectContaining({ report: expect.any(Function) }),
    );
  });
});
