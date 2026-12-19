import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  __resetDbPromiseForTesting,
  ensureLocalStorageMigrated,
  getDB,
  migrateFromLocalStorage,
  resetDbForTests,
} from 'src/utils/indexed-db';
import { clearAllDirtyChapters, markChapterDirty } from 'src/utils/chapter-embedding-debouncer';
import { EmbeddingQueue } from 'src/services/embedding-queue';
import { useAIProcessingStore } from 'src/stores/ai-processing';
import { useAIModelsStore } from 'src/stores/ai-models';
import { useBooksStore } from 'src/stores/books';
import { useCoverHistoryStore } from 'src/stores/cover-history';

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

  it('ensureLocalStorageMigrated 并发调用单飞去重，且所有旧表迁完后才放行 Store 加载', async () => {
    sessionStorage.clear();
    localStorage.setItem(
      'tsukuyomi-books',
      JSON.stringify([
        {
          id: 'legacy-book-2',
          title: '旧版迁移书',
          createdAt: new Date(1000).toISOString(),
          lastEdited: new Date(2000).toISOString(),
          volumes: [],
        },
      ]),
    );
    localStorage.setItem(
      'tsukuyomi-models',
      JSON.stringify([
        {
          id: 'legacy-model-1',
          name: 'Legacy Model',
          provider: 'openai',
          model: 'gpt-4o-mini',
          apiKey: '',
          baseUrl: 'https://api.openai.com/v1',
          enabled: true,
          temperature: 0.7,
          maxInputTokens: 128000,
          maxOutputTokens: 4096,
          isDefault: {
            translation: { enabled: false, temperature: 0.7 },
            proofreading: { enabled: false, temperature: 0.7 },
            termsTranslation: { enabled: false, temperature: 0.7 },
            assistant: { enabled: false, temperature: 0.7 },
          },
          lastEdited: new Date(2000).toISOString(),
        },
      ]),
    );
    localStorage.setItem(
      'tsukuyomi-cover-history',
      JSON.stringify([
        {
          id: 'legacy-cover-1',
          url: 'https://example.com/legacy-cover.png',
          addedAt: new Date(2000).toISOString(),
        },
      ]),
    );

    const openSpy = vi.spyOn(indexedDB, 'open');
    // 模拟 App.vue 与 MainLayout 并发调用，应共享同一迁移 Promise
    await Promise.all([ensureLocalStorageMigrated(), ensureLocalStorageMigrated()]);

    expect(sessionStorage.getItem('indexeddb-migration-done')).toBe('true');

    const booksStore = useBooksStore();
    const aiModelsStore = useAIModelsStore();
    const coverHistoryStore = useCoverHistoryStore();
    await Promise.all([
      booksStore.loadBooks(),
      aiModelsStore.loadModels(),
      coverHistoryStore.loadCoverHistory(),
    ]);

    expect(booksStore.books.map((b) => b.id)).toContain('legacy-book-2');
    expect(aiModelsStore.models.map((m) => m.id)).toContain('legacy-model-1');
    expect(coverHistoryStore.covers.map((c) => c.id)).toContain('legacy-cover-1');

    // 同会话再次调用直接命中 sessionStorage 标记，不重复迁移
    const callsAfterFirst = openSpy.mock.calls.length;
    await ensureLocalStorageMigrated();
    expect(openSpy.mock.calls.length).toBe(callsAfterFirst);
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
