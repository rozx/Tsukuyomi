import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  __resetDbPromiseForTesting,
  getDB,
  migrateFromLocalStorage,
  resetDbForTests,
} from 'src/utils/indexed-db';
import { clearAllDirtyChapters, markChapterDirty } from 'src/utils/chapter-embedding-debouncer';
import { EmbeddingQueue } from 'src/services/embedding-queue';
import { useAIProcessingStore } from 'src/stores/ai-processing';

describe('测试基础设施 · IndexedDB 惰性重置与防抖定时器清理', () => {
  afterEach(() => {
    clearAllDirtyChapters();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('数据库从未打开时，resetDbForTests 不应触发 indexedDB.open', async () => {
    await __resetDbPromiseForTesting();
    const openSpy = vi.spyOn(indexedDB, 'open');

    await resetDbForTests();

    expect(openSpy).not.toHaveBeenCalled();
  });

  it('数据库已打开时，resetDbForTests 使用单次多表事务清空所有仓库', async () => {
    const db = await getDB();
    await db.put('books', {
      id: 'b1',
      title: '测试书',
      createdAt: new Date(0),
      lastEdited: new Date(0),
    });
    await db.put('memories', {
      id: 'm1',
      bookId: 'b1',
      content: '正文',
      summary: '摘要',
      createdAt: 1,
      lastAccessedAt: 1,
    });
    await db.put('settings', {
      key: 'app',
      lastEdited: new Date(0),
    } as never);

    const txSpy = vi.spyOn(db, 'transaction');

    await resetDbForTests();

    expect(txSpy).toHaveBeenCalledTimes(1);
    expect(await db.get('books', 'b1')).toBeUndefined();
    expect(await db.get('memories', 'm1')).toBeUndefined();
    expect(await db.get('settings', 'app')).toBeUndefined();
  });

  it('写入数据后即使经过 __resetDbPromiseForTesting 关闭连接，resetDbForTests 仍会清空数据', async () => {
    const db = await getDB();
    await db.put('sync-chapter-baselines', {
      chapterId: 'c1',
      bookId: 'b1',
      hash: 'h1',
      recordedAt: 1,
    });
    await __resetDbPromiseForTesting();

    await resetDbForTests();

    const reopened = await getDB();
    expect(await reopened.get('sync-chapter-baselines', 'c1')).toBeUndefined();
  });

  it('migrateFromLocalStorage 动态加载 LibraryPersistence 并迁移旧书籍数据', async () => {
    localStorage.setItem(
      'tsukuyomi-books',
      JSON.stringify([
        {
          id: 'legacy-book',
          title: '旧版书籍',
          createdAt: new Date(1000).toISOString(),
          lastEdited: new Date(2000).toISOString(),
          volumes: [],
        },
      ]),
    );

    await migrateFromLocalStorage();

    const db = await getDB();
    const migrated = await db.get('books', 'legacy-book');
    expect(migrated?.title).toBe('旧版书籍');
    expect(localStorage.getItem('tsukuyomi-books')).toBeNull();
  });

  it('clearAllDirtyChapters 清空全部待触发的章节防抖定时器', async () => {
    vi.useFakeTimers();
    const enqueueSpy = vi.spyOn(EmbeddingQueue, 'enqueueChapter').mockImplementation(() => {});

    markChapterDirty('ch-1');
    markChapterDirty('ch-2');
    clearAllDirtyChapters();

    await vi.advanceTimersByTimeAsync(120_000);
    expect(enqueueSpy).not.toHaveBeenCalled();
  });

  it('AIProcessingStore 在 node 环境下无 window 时节流定时正常，并在 resetDbForTests 时清理', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const store = useAIProcessingStore();
    const taskId = await store.addTask({
      type: 'translation',
      modelName: 'test-model',
      status: 'thinking',
      message: 'start',
    });

    await store.appendThinkingMessage(taskId, 'chunk-1');
    await store.appendThinkingMessage(taskId, 'chunk-2');

    await resetDbForTests();
    await vi.advanceTimersByTimeAsync(2_000);
    expect(store.activeTasks.find((t) => t.id === taskId)?.thinkingMessage).toContain('chunk-1');
    expect(store.activeTasks.find((t) => t.id === taskId)?.thinkingMessage).not.toContain(
      'chunk-2',
    );
  });
});
