import './setup';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Memory } from 'src/models/memory';
import {
  selectRecentMemoriesWithinBudget,
  selectRelevantMemoriesForChunk,
} from 'src/services/agent-base/chunk/chunk-memories';
import { MemoryService } from 'src/services/memory-service';
import { useSettingsStore } from 'src/stores/settings';

/**
 * 相关性打分用不了时的兜底：按最近访问取记忆并装进字符预算。站内翻译的注入与
 * selectRelevantMemoriesForChunk 自己的兜底用的是这同一个函数。
 */

function memory(id: string, summary: string): Memory {
  return { id, bookId: 'book-1', content: summary, summary, createdAt: 0, lastAccessedAt: 0 };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('基底 · 按最近访问取记忆（打分用不了时的兜底）', () => {
  it('按最近访问读取指定条数，读取本身不算一次访问', async () => {
    const recent = vi
      .spyOn(MemoryService, 'getRecentMemories')
      .mockResolvedValue([memory('m1', '甲'), memory('m2', '乙')]);

    const selected = await selectRecentMemoriesWithinBudget('book-1', 15);

    expect(selected.map((value) => value.id)).toEqual(['m1', 'm2']);
    expect(recent).toHaveBeenCalledWith('book-1', 15, 'lastAccessedAt', false);
  });

  it('超出字符预算的记忆不带', async () => {
    await useSettingsStore().updateMemoryInjection({ charBudget: 500 });
    vi.spyOn(MemoryService, 'getRecentMemories').mockResolvedValue([
      memory('m1', '短'),
      memory('m2', '长'.repeat(600)),
    ]);

    const selected = await selectRecentMemoriesWithinBudget('book-1', 15);
    expect(selected.map((value) => value.id)).toEqual(['m1']);
  });

  it('没有记忆时为空', async () => {
    vi.spyOn(MemoryService, 'getRecentMemories').mockResolvedValue([]);
    expect(await selectRecentMemoriesWithinBudget('book-1', 15)).toEqual([]);
  });

  it('相关性打分失败时的兜底取的是同一批：最近 15 条', async () => {
    vi.spyOn(MemoryService, 'getAllBookMemories').mockRejectedValue(new Error('打分用不了'));
    const recent = vi
      .spyOn(MemoryService, 'getRecentMemories')
      .mockResolvedValue([memory('m1', '甲')]);
    vi.spyOn(console, 'warn').mockImplementation(() => {});

    const selected = await selectRelevantMemoriesForChunk('book-1', '原文');

    expect(selected).toEqual({
      memories: [memory('m1', '甲')],
      breakdowns: {},
      fromFallback: true,
      totalMemoryCount: 1,
    });
    expect(recent).toHaveBeenCalledWith('book-1', 15, 'lastAccessedAt', false);
  });
});
