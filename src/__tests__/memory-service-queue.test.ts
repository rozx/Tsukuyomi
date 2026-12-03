import { describe, test, expect, beforeEach, afterEach, spyOn, mock } from 'bun:test';
import './setup';
import { MemoryService } from 'src/services/memory-service';
import { EmbeddingQueue } from 'src/services/embedding-queue';
import { getDB } from 'src/utils/indexed-db';

async function clearMemories() {
  const db = await getDB();
  const tx = db.transaction('memories', 'readwrite');
  await tx.objectStore('memories').clear();
  await tx.done;
}

describe('MemoryService - EmbeddingQueue 联动', () => {
  let enqueueSpy: ReturnType<typeof spyOn>;
  let cancelSpy: ReturnType<typeof spyOn>;

  beforeEach(async () => {
    await clearMemories();
    EmbeddingQueue.__resetForTesting();
    enqueueSpy = spyOn(EmbeddingQueue, 'enqueue').mockImplementation(() => {});
    cancelSpy = spyOn(EmbeddingQueue, 'cancel').mockImplementation(() => {});
  });

  afterEach(() => {
    mock.restore();
    EmbeddingQueue.__resetForTesting();
  });

  test('createMemory 成功后 enqueue 新记忆 id', async () => {
    const mem = await MemoryService.createMemory('book-q', '内容', '摘要');
    expect(enqueueSpy).toHaveBeenCalledTimes(1);
    // enqueue(memoryId, bookId):队列按书串行化需要 bookId
    expect(enqueueSpy).toHaveBeenCalledWith(mem.id, 'book-q');
  });

  test('updateMemory 文本变化时 enqueue', async () => {
    const mem = await MemoryService.createMemory('book-q', '原始内容', '原始摘要');
    enqueueSpy.mockClear();

    await MemoryService.updateMemory('book-q', mem.id, '新内容', '新摘要');
    expect(enqueueSpy).toHaveBeenCalledTimes(1);
    expect(enqueueSpy).toHaveBeenCalledWith(mem.id, 'book-q');
  });

  test('updateMemory 文本未变时不 enqueue', async () => {
    const mem = await MemoryService.createMemory('book-q', '不变内容', '不变摘要');
    enqueueSpy.mockClear();

    // 用相同的 content/summary 更新(仅 lastAccessedAt 变化)
    await MemoryService.updateMemory('book-q', mem.id, '不变内容', '不变摘要');
    expect(enqueueSpy).not.toHaveBeenCalled();
  });

  test('deleteMemory 调用 cancel', async () => {
    const mem = await MemoryService.createMemory('book-q', '待删除', '摘要');
    cancelSpy.mockClear();

    await MemoryService.deleteMemory('book-q', mem.id);
    expect(cancelSpy).toHaveBeenCalledTimes(1);
    expect(cancelSpy).toHaveBeenCalledWith(mem.id);
  });

  test('updateMemoryEmbeddingOnly 不触发 enqueue(避免死循环)', async () => {
    const db = await getDB();
    await db.put('memories', {
      id: 'emb-loop-test',
      bookId: 'book-q',
      content: 'c',
      summary: 's',
      createdAt: 1,
      lastAccessedAt: 1,
    });
    enqueueSpy.mockClear();

    await MemoryService.updateMemoryEmbeddingOnly('emb-loop-test', [[0.1]], 'v1');
    expect(enqueueSpy).not.toHaveBeenCalled();
  });

  test('updateMemory 文本变化时在写事务内清除旧 embeddings/embeddingModel，文本未变时保留', async () => {
    const mem = await MemoryService.createMemory('book-q', '旧内容', '旧摘要');
    await MemoryService.updateMemoryEmbeddingOnly(mem.id, [[0.3, 0.7]], 'model-v1');
    enqueueSpy.mockClear();

    // 文本未变：DB 与缓存都保留向量
    await MemoryService.updateMemory('book-q', mem.id, '旧内容', '旧摘要');
    const unchangedDb = await (await getDB()).get('memories', mem.id);
    expect(unchangedDb?.embeddings).toEqual([[0.3, 0.7]]);
    expect(unchangedDb?.embeddingModel).toBe('model-v1');
    const unchangedCached = await MemoryService.getMemory('book-q', mem.id);
    expect(unchangedCached?.embeddings).toEqual([[0.3, 0.7]]);
    expect(unchangedCached?.embeddingModel).toBe('model-v1');

    // 文本变化：DB 原子清除旧向量，防止刷新丢失队列后永久漏算
    await MemoryService.updateMemory('book-q', mem.id, '新内容', '旧摘要');
    const changedDb = await (await getDB()).get('memories', mem.id);
    expect(changedDb?.embeddings).toBeUndefined();
    expect(changedDb?.embeddingModel).toBeUndefined();
    expect(enqueueSpy).toHaveBeenCalledWith(mem.id, 'book-q');
  });

  test('createMemoryWithId 更新既有记忆且文本变化时清除旧向量，未变时保留', async () => {
    const mem = await MemoryService.createMemoryWithId('book-q', 'm-sync-1', '原文', '原摘要');
    await MemoryService.updateMemoryEmbeddingOnly(mem.id, [[0.4, 0.6]], 'model-v1');
    enqueueSpy.mockClear();

    // 文本未变：保留向量
    await MemoryService.createMemoryWithId('book-q', 'm-sync-1', '原文', '原摘要');
    const kept = await (await getDB()).get('memories', 'm-sync-1');
    expect(kept?.embeddings).toEqual([[0.4, 0.6]]);
    expect(kept?.embeddingModel).toBe('model-v1');
    expect(enqueueSpy).not.toHaveBeenCalled();

    // 文本变化：清除旧向量并入队
    await MemoryService.createMemoryWithId('book-q', 'm-sync-1', '改后正文', '原摘要');
    const cleared = await (await getDB()).get('memories', 'm-sync-1');
    expect(cleared?.embeddings).toBeUndefined();
    expect(cleared?.embeddingModel).toBeUndefined();
    expect(enqueueSpy).toHaveBeenCalledWith('m-sync-1', 'book-q');
  });
});
