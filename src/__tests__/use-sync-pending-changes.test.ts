import './setup';
import { afterEach, beforeEach, describe, expect, it, mock, spyOn } from 'bun:test';
import { effectScope, nextTick, reactive } from 'vue';
import * as AIModelsStore from 'src/stores/ai-models';
import * as BooksStore from 'src/stores/books';
import * as CoverHistoryStore from 'src/stores/cover-history';
import * as SettingsStore from 'src/stores/settings';
import { dispatchMemoryChanged } from 'src/services/memory-cache';
import { MemoryService } from 'src/services/memory-service';
import { useSyncPendingChanges, useSyncStatusDisplay } from 'src/composables/useSyncPendingChanges';
import { getDB } from 'src/utils/indexed-db';

const flushPendingChanges = async () => {
  await Promise.resolve();
  await nextTick();
  await new Promise((resolve) => setTimeout(resolve, 0));
  await nextTick();
  await Promise.resolve();
};

describe('useSyncPendingChanges', () => {
  const settingsStore = reactive({
    uiLocale: 'zh-CN',
    isSyncing: false,
    gistSync: {
      enabled: true,
      lastSyncTime: 1_000,
      deletedNovelIds: [],
      deletedModelIds: [],
      deletedCoverIds: [],
      deletedMemoryIds: [],
    },
    settings: { lastEdited: 0 },
  });

  const booksStore = reactive({
    books: [{ id: 'book-1', title: '测试书籍' }],
  });

  const aiModelsStore = reactive({ models: [] });
  const coverHistoryStore = reactive({ covers: [] });

  beforeEach(() => {
    settingsStore.uiLocale = 'zh-CN';
    settingsStore.gistSync.enabled = true;
    settingsStore.isSyncing = false;
    settingsStore.gistSync.lastSyncTime = 1_000;
    settingsStore.gistSync.deletedNovelIds = [];
    settingsStore.gistSync.deletedModelIds = [];
    settingsStore.gistSync.deletedCoverIds = [];
    settingsStore.gistSync.deletedMemoryIds = [];
    settingsStore.settings.lastEdited = 0;
    booksStore.books = [{ id: 'book-1', title: '测试书籍' }];
    aiModelsStore.models = [];
    coverHistoryStore.covers = [];

    spyOn(SettingsStore, 'useSettingsStore').mockReturnValue(settingsStore as any);
    spyOn(BooksStore, 'useBooksStore').mockReturnValue(booksStore as any);
    spyOn(AIModelsStore, 'useAIModelsStore').mockReturnValue(aiModelsStore as any);
    spyOn(CoverHistoryStore, 'useCoverHistoryStore').mockReturnValue(coverHistoryStore as any);
  });

  afterEach(() => {
    mock.restore();
  });

  it('应将新增和编辑的记忆显示为待同步变更', async () => {
    spyOn(MemoryService, 'getAllMemoriesForBooksFlat').mockResolvedValue([
      {
        id: 'mem-new',
        bookId: 'book-1',
        content: '新的记忆内容',
        summary: '新增记忆',
        createdAt: 1_500,
        lastAccessedAt: 1_500,
      },
      {
        id: 'mem-edited',
        bookId: 'book-1',
        content: '已有记忆内容',
        summary: '编辑过的记忆',
        createdAt: 500,
        lastAccessedAt: 1_800,
      },
    ]);

    const scope = effectScope();
    const state = scope.run(() => useSyncPendingChanges());

    await flushPendingChanges();

    expect(state?.pendingItems.value).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: 'memory',
          action: 'added',
          label: '新增记忆',
          changedAt: 1_500,
        }),
        expect.objectContaining({
          kind: 'memory',
          action: 'edited',
          label: '编辑过的记忆',
          changedAt: 1_800,
        }),
      ]),
    );

    scope.stop();
  });

  it('收到记忆变更事件后应刷新列表，并忽略 embedding-only 更新', async () => {
    let currentMemories: Array<{
      id: string;
      bookId: string;
      content: string;
      summary: string;
      createdAt: number;
      lastAccessedAt: number;
    }> = [];

    const getMemoriesSpy = spyOn(MemoryService, 'getAllMemoriesForBooksFlat').mockImplementation(
      () => Promise.resolve(currentMemories),
    );

    const scope = effectScope();
    const state = scope.run(() => useSyncPendingChanges());

    await flushPendingChanges();
    expect(state?.pendingItems.value).toEqual([]);
    expect(getMemoriesSpy).toHaveBeenCalledTimes(1);

    currentMemories = [
      {
        id: 'mem-1',
        bookId: 'book-1',
        content: '内容',
        summary: '事件刷新后的记忆',
        createdAt: 500,
        lastAccessedAt: 1_900,
      },
    ];

    dispatchMemoryChanged({ bookId: 'book-1', memoryId: 'mem-1', action: 'updated' });
    await flushPendingChanges();

    expect(state?.pendingItems.value).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: 'memory',
          action: 'edited',
          label: '事件刷新后的记忆',
          changedAt: 1_900,
        }),
      ]),
    );
    expect(getMemoriesSpy).toHaveBeenCalledTimes(2);

    dispatchMemoryChanged({ bookId: 'book-1', memoryId: 'mem-1', action: 'embedding-updated' });
    await flushPendingChanges();

    expect(getMemoriesSpy).toHaveBeenCalledTimes(2);

    scope.stop();
  });

  it('AI 读取记忆只刷新访问时间，不产生待同步变更或重新扫描', async () => {
    const db = await getDB();
    await db.put('memories', {
      id: 'mem-accessed',
      bookId: 'book-1',
      content: '被 AI 读取的记忆',
      summary: '访问后的记忆',
      createdAt: 500,
      lastAccessedAt: 500,
    });

    const scope = effectScope();
    const state = scope.run(() => useSyncPendingChanges());

    await flushPendingChanges();
    expect(state?.pendingItems.value).toEqual([]);
    const reads = spyOn(MemoryService, 'getAllMemoriesForBooksFlat');

    await MemoryService.getRecentMemories('book-1');
    await flushPendingChanges();
    expect(state?.pendingItems.value).toEqual([]);
    expect(reads).not.toHaveBeenCalled();

    scope.stop();
  });

  it('同步面板与系统栏在五种状态使用一致且可区分的图标', async () => {
    booksStore.books = [];
    settingsStore.gistSync.enabled = false;
    settingsStore.gistSync.lastSyncTime = 0;
    const scope = effectScope();
    const state = scope.run(() =>
      useSyncStatusDisplay({ disabled: '', syncing: '', pending: '', synced: '', unsynced: '' }),
    )!;
    const check = (status: typeof state.syncState.value, icon: typeof state.syncIcon.value) => {
      expect(state.syncStatus.value.icon).toBe(icon);
      expect(state.syncState.value).toBe(status);
      expect(state.syncIcon.value).toBe(icon);
    };
    try {
      check('idle', 'pi pi-cloud');
      settingsStore.gistSync.enabled = true;
      check('pending', 'pi pi-clock');
      settingsStore.isSyncing = true;
      check('syncing', 'pi pi-spin pi-sync');
      settingsStore.gistSync.lastSyncTime = 1000;
      settingsStore.isSyncing = false;
      await flushPendingChanges();
      check('ok', 'pi pi-check-circle');
      settingsStore.gistSync.deletedNovelIds = [{ id: 'removed', deletedAt: 2000 }] as never;
      await flushPendingChanges();
      check('changes', 'pi pi-cloud-upload');
    } finally {
      scope.stop();
    }
  });

  it('删除记录与状态文案跟随界面语言', async () => {
    settingsStore.uiLocale = 'en-US';
    booksStore.books = [];
    settingsStore.gistSync.deletedNovelIds = [{ id: 'b9', deletedAt: 2_000 }] as never;
    settingsStore.gistSync.deletedMemoryIds = [{ id: 'm9', deletedAt: 2_000 }] as never;
    const colors = { disabled: '', syncing: '', pending: '', synced: '', unsynced: '' };

    const scope = effectScope();
    const state = scope.run(() => useSyncStatusDisplay(colors));
    await flushPendingChanges();

    expect(state?.pendingItems.value.map((item) => item.label).sort()).toEqual([
      'Book b9',
      'Memory m9',
    ]);
    expect(state?.syncStatus.value.label).toBe('2 changes');
    settingsStore.uiLocale = 'zh-TW';
    expect(state?.syncStatus.value.label).toBe('2 項變更');
    scope.stop();
  });

  it('在 Tsukuyomi Cloud 模式下应按登录、锁定、同步中、待同步、已同步五种状态联动顶栏与待同步计数', async () => {
    const CloudSyncStoreModule = await import('src/stores/cloud-sync');
    const cloudStore = reactive({
      account: null as null | {
        enabled: boolean;
        email: string;
        lastSyncTime: number;
        syncInterval?: number;
        storageWritePaused: boolean;
      },
      isLoggedIn: false,
      isUnlocked: false,
      isSyncing: false,
    });
    spyOn(CloudSyncStoreModule, 'useCloudSyncStore').mockReturnValue(cloudStore as any);
    (settingsStore.settings as Record<string, unknown>).syncProvider = 'cloud';
    settingsStore.gistSync.enabled = false;
    booksStore.books = [];

    const scope = effectScope();
    const state = scope.run(() =>
      useSyncStatusDisplay({ disabled: '', syncing: '', pending: '', synced: '', unsynced: '' }),
    )!;
    try {
      // 未登录
      expect(state.activeProvider.value).toBe('cloud');
      expect(state.syncState.value).toBe('idle');
      expect(state.syncIcon.value).toBe('pi pi-cloud');

      // 已登录但未解锁
      cloudStore.account = {
        enabled: true,
        email: 'reader@rozx.moe',
        lastSyncTime: 0,
        syncInterval: 300_000,
        storageWritePaused: false,
      };
      cloudStore.isLoggedIn = true;
      expect(state.syncState.value).toBe('locked');
      expect(state.syncIcon.value).toBe('pi pi-lock');

      // 已解锁尚未同步
      cloudStore.isUnlocked = true;
      expect(state.syncState.value).toBe('pending');
      expect(state.syncIcon.value).toBe('pi pi-clock');

      // 云同步中
      cloudStore.isSyncing = true;
      expect(state.syncState.value).toBe('syncing');
      expect(state.syncIcon.value).toBe('pi pi-spin pi-sync');

      // 云同步完成
      cloudStore.isSyncing = false;
      cloudStore.account.lastSyncTime = 5_000;
      await flushPendingChanges();
      expect(state.syncState.value).toBe('ok');
      expect(state.nextSyncTime.value).toBe(305_000);

      // 本地修改晚于云同步时间 -> changes
      settingsStore.settings.lastEdited = 6_000;
      await flushPendingChanges();
      expect(state.syncState.value).toBe('changes');
      expect(state.pendingCount.value).toBe(1);
    } finally {
      delete (settingsStore.settings as Record<string, unknown>).syncProvider;
      scope.stop();
    }
  });

  it('syncProvider 为 none 时强制展示未启用状态且不计算下次同步时间', () => {
    (settingsStore.settings as Record<string, unknown>).syncProvider = 'none';
    settingsStore.gistSync.enabled = true;
    settingsStore.gistSync.lastSyncTime = 5_000;

    const scope = effectScope();
    const state = scope.run(() =>
      useSyncStatusDisplay({ disabled: '', syncing: '', pending: '', synced: '', unsynced: '' }),
    )!;
    try {
      expect(state.activeProvider.value).toBe('none');
      expect(state.syncState.value).toBe('idle');
      expect(state.nextSyncTime.value).toBeNull();
    } finally {
      delete (settingsStore.settings as Record<string, unknown>).syncProvider;
      scope.stop();
    }
  });

  it('useAutoSync 已调度时，nextSyncTime 应以实际调度时刻为准而非陈旧的 lastSyncTime + interval', async () => {
    const { vi } = await import('vitest');
    const CloudSyncStoreModule = await import('src/stores/cloud-sync');
    const { useAutoSync } = await import('src/composables/useAutoSync');
    const consoleErrorSpy = spyOn(console, 'error').mockImplementation(() => {});

    vi.useFakeTimers();
    const baseNow = new Date('2026-12-19T05:40:00Z').getTime();
    vi.setSystemTime(baseNow);

    const cloudStore = reactive({
      account: {
        enabled: true,
        email: 'reader@rozx.moe',
        // 40 分钟前同步过，间隔 5 分钟
        lastSyncTime: baseNow - 40 * 60_000,
        syncInterval: 300_000,
        storageWritePaused: false,
      },
      isLoggedIn: true,
      isUnlocked: true,
      isSyncing: false,
      // 模拟再次打开网页时补跑因离线失败，lastSyncTime 未更新
      syncNow: mock(() => Promise.reject(new Error('offline'))),
    });
    spyOn(CloudSyncStoreModule, 'useCloudSyncStore').mockReturnValue(cloudStore as never);
    (settingsStore.settings as Record<string, unknown>).syncProvider = 'cloud';
    settingsStore.gistSync.enabled = false;
    booksStore.books = [];

    const autoSync = useAutoSync();
    const scope = effectScope();
    const state = scope.run(() =>
      useSyncStatusDisplay({ disabled: '', syncing: '', pending: '', synced: '', unsynced: '' }),
    )!;
    try {
      autoSync.setupAutoSync();
      await vi.advanceTimersByTimeAsync(0);
      await nextTick();

      // 即使 lastSyncTime 仍是 40 分钟前，nextSyncTime 也必须是 now + 5m，而非 35 分钟前
      expect(state.nextSyncTime.value).toBe(baseNow + 300_000);
      expect(consoleErrorSpy).toHaveBeenCalled();
    } finally {
      autoSync.cleanup();
      delete (settingsStore.settings as Record<string, unknown>).syncProvider;
      scope.stop();
      vi.useRealTimers();
    }
  });
});
