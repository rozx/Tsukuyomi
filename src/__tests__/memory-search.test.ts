import { afterEach, describe, expect, mock, spyOn, test } from 'bun:test';
import './setup';
import type { Memory } from '../models/memory';
import { EmbeddingService } from '../services/embedding-service';
import { MemoryService } from '../services/memory-service';
import { useSettingsStore } from '../stores/settings';

function makeMemory(overrides: Partial<Memory>): Memory {
  return {
    id: 'memory-id',
    bookId: 'book-search',
    content: '',
    summary: '',
    createdAt: 1,
    lastAccessedAt: 1,
    ...overrides,
  };
}

describe('MemoryService - 生产记忆搜索', () => {
  afterEach(() => {
    mock.restore();
  });

  test('已加载模型关闭总开关后，工具搜索只使用关键词', async () => {
    useSettingsStore().settings.enableLocalEmbedding = false;
    spyOn(MemoryService, 'getAllBookMemories').mockResolvedValue([
      makeMemory({ id: 'keyword', summary: '敬语规则', lastAccessedAt: Date.now() }),
    ]);
    spyOn(EmbeddingService, 'isReady').mockReturnValue(true);
    const embed = spyOn(EmbeddingService, 'embedBatch').mockResolvedValue([
      new Float32Array([1, 0]),
    ]);
    const results = await MemoryService.searchMemoriesWithScores('book-search', '敬语规则');
    expect(embed).not.toHaveBeenCalled();
    expect(results[0]?.breakdown.scoringMode).toBe('fallback');
  });

  test('语义服务未就绪时走同一关键词评分，旧的精准记忆胜过新的弱匹配', async () => {
    const now = Date.now();
    const memories = [
      makeMemory({ id: 'exact-old', summary: '芬恩敬语规则', lastAccessedAt: 1 }),
      makeMemory({
        id: 'partial-new',
        summary: '芬恩的其他设定',
        createdAt: now,
        lastAccessedAt: now,
      }),
      makeMemory({
        id: 'unrelated-new',
        summary: '王都地理资料',
        createdAt: now,
        lastAccessedAt: now,
      }),
    ];
    spyOn(MemoryService, 'getAllBookMemories').mockResolvedValue(memories);
    spyOn(EmbeddingService, 'isReady').mockReturnValue(false);

    const result = await MemoryService.searchMemoriesWithScores('book-search', '芬恩敬语规则', 5);

    expect(result[0]!.memory.id).toBe('exact-old');
    expect(result[0]!.breakdown.recencyWeighted).toBeLessThan(0.001);
    expect(result.some((item) => item.memory.id === 'unrelated-new')).toBe(false);
  });
});

test('主动记忆查询先精排再截取，关闭嵌入不调用重排', async () => {
  const { LocalReranker } = await import('../services/local-reranker');
  const { MEMORY_EMBEDDING_VERSION } = await import('../utils/memory-embedding-lookup');
  try {
    useSettingsStore().settings.enableLocalEmbedding = true;
    spyOn(MemoryService, 'getAllBookMemories').mockResolvedValue(
      ['公会登记', '复仇动机'].map((summary, i) =>
        makeMemory({
          id: String(i),
          summary,
          embeddings: [[1, 0]],
          embeddingModel: MEMORY_EMBEDDING_VERSION,
        }),
      ),
    );
    spyOn(EmbeddingService, 'isReady').mockReturnValue(true);
    spyOn(EmbeddingService, 'embedBatch').mockResolvedValue([new Float32Array([1, 0])]);
    const rank = spyOn(LocalReranker, 'predict').mockResolvedValue([-4, 4]);
    const result = await MemoryService.searchMemoriesWithScores(
      'book-search',
      '雷因为什么要当冒险者',
      1,
    );
    expect(result.map((r) => r.memory.id)).toEqual(['1']);
    const { findRelatedMemories } = await import('../services/agent-base/worldbuilding/memories');
    await findRelatedMemories('book-search', ['雷因'], 1);
    expect(rank).toHaveBeenCalledTimes(1);
    useSettingsStore().settings.enableLocalEmbedding = false;
    await MemoryService.searchMemoriesWithScores('book-search', '雷因为什么要当冒险者', 1);
    expect(rank).toHaveBeenCalledTimes(1);
  } finally {
    mock.restore();
  }
});
