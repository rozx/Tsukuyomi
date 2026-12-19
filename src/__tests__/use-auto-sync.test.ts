import './setup';
import { afterEach, beforeEach, describe, expect, it, mock, spyOn } from 'bun:test';
import { nextTick, reactive } from 'vue';
import { vi } from 'vitest';
import * as SettingsStore from 'src/stores/settings';
import * as SyncExecutorModule from 'src/composables/useSyncExecutor';
import { SyncType } from 'src/models/sync';

const { useAutoSync } = await import('src/composables/useAutoSync');

describe('useAutoSync', () => {
  let executeSyncMock: ReturnType<typeof mock>;
  let autoSync: ReturnType<typeof useAutoSync>;
  let consoleWarnSpy: ReturnType<typeof spyOn>;
  let settingsStore: {
    uiLocale: string;
    gistSync: {
      enabled: boolean;
      lastSyncTime: number;
      syncInterval: number;
      syncType: SyncType;
      syncParams: Record<string, string>;
      secret: string;
      apiEndpoint: string;
    };
    isSyncing: boolean;
    isRestoringSyncSnapshot: boolean;
    setSyncing: ReturnType<typeof mock>;
    resetSyncProgress: ReturnType<typeof mock>;
  };

  beforeEach(() => {
    executeSyncMock = mock(() => Promise.resolve({ success: true, restorableItems: [] }));
    consoleWarnSpy = spyOn(console, 'warn').mockImplementation(() => {});
    settingsStore = reactive({
      uiLocale: 'zh-CN',
      gistSync: {
        enabled: true,
        lastSyncTime: 0,
        syncInterval: 300000,
        syncType: SyncType.Gist,
        syncParams: {
          gistId: 'test-gist',
          username: 'tester',
        },
        secret: 'test-secret',
        apiEndpoint: '',
      },
      isSyncing: false,
      isRestoringSyncSnapshot: true,
      setSyncing: mock((value: boolean) => {
        settingsStore.isSyncing = value;
      }),
      resetSyncProgress: mock(() => {}),
    });

    spyOn(SettingsStore, 'useSettingsStore').mockReturnValue(settingsStore as any);
    spyOn(SyncExecutorModule, 'useSyncExecutor').mockReturnValue({
      executeSync: executeSyncMock,
    } as any);

    autoSync = useAutoSync();
  });

  afterEach(() => {
    autoSync.cleanup();
    mock.restore();
  });

  it('恢复修订版本快照期间应跳过自动同步', async () => {
    await autoSync.performAutoSync();

    expect(executeSyncMock).not.toHaveBeenCalled();
    expect(settingsStore.setSyncing).not.toHaveBeenCalled();
    expect(consoleWarnSpy).toHaveBeenCalledWith(
      '[useAutoSync] 修订版本恢复进行中，跳过此次自动同步',
    );
  });

  describe('定时器', () => {
    beforeEach(() => {
      vi.useFakeTimers();
      settingsStore.isRestoringSyncSnapshot = false;
    });
    afterEach(() => {
      vi.useRealTimers();
    });

    it('同步状态字段变化（同步时间、已知哈希等）不重置定时器', async () => {
      autoSync.setupAutoSync();
      await vi.advanceTimersByTimeAsync(200000);
      // 每次同步都会改这些字段；若因此重置定时器，下一次自动同步会被一再推迟
      settingsStore.gistSync.lastSyncTime = 123;
      (settingsStore.gistSync as Record<string, unknown>).knownRemoteHashes = { a: 'h' };
      await nextTick();
      await vi.advanceTimersByTimeAsync(100000);

      expect(executeSyncMock).toHaveBeenCalledTimes(1);
    });

    it('同步间隔变化后按新间隔重新计时', async () => {
      autoSync.setupAutoSync();
      settingsStore.gistSync.syncInterval = 60000;
      await nextTick();
      await vi.advanceTimersByTimeAsync(60000);

      expect(executeSyncMock).toHaveBeenCalledTimes(1);
    });

    it('关闭同步后不再触发', async () => {
      autoSync.setupAutoSync();
      settingsStore.gistSync.enabled = false;
      await nextTick();
      await vi.advanceTimersByTimeAsync(600000);

      expect(executeSyncMock).not.toHaveBeenCalled();
    });

    it('激活 Tsukuyomi Cloud 且已解锁时仅触发云自动同步，不触发 Gist', async () => {
      const CloudSyncStoreModule = await import('src/stores/cloud-sync');
      const syncNowMock = mock(() =>
        Promise.resolve({ latestSeq: 2, pulledCount: 0, invalidatedChapters: 0, pushedCount: 1 }),
      );
      const cloudStore = reactive({
        account: {
          enabled: true,
          syncInterval: 60000,
          storageWritePaused: false,
          lastSyncTime: 0,
        },
        isUnlocked: true,
        isSyncing: false,
        syncNow: syncNowMock,
      });
      spyOn(CloudSyncStoreModule, 'useCloudSyncStore').mockReturnValue(cloudStore as any);
      (settingsStore as Record<string, unknown>).settings = { syncProvider: 'cloud' };

      autoSync.cleanup();
      autoSync = useAutoSync();
      autoSync.setupAutoSync();

      await vi.advanceTimersByTimeAsync(60000);
      expect(syncNowMock).toHaveBeenCalledTimes(1);
      expect(executeSyncMock).not.toHaveBeenCalled();

      // 锁定后跳过自动同步
      cloudStore.isUnlocked = false;
      await nextTick();
      await vi.advanceTimersByTimeAsync(120000);
      expect(syncNowMock).toHaveBeenCalledTimes(1);

      // 解锁但触发 5 GB 只读熔断时也应跳过自动同步
      cloudStore.isUnlocked = true;
      cloudStore.account.storageWritePaused = true;
      await nextTick();
      await vi.advanceTimersByTimeAsync(120000);
      expect(syncNowMock).toHaveBeenCalledTimes(1);
    });

    it('syncProvider 为 none 时既不触发 Gist 也不触发 Cloud 自动同步', async () => {
      const CloudSyncStoreModule = await import('src/stores/cloud-sync');
      const syncNowMock = mock(() => Promise.resolve({}));
      spyOn(CloudSyncStoreModule, 'useCloudSyncStore').mockReturnValue(
        reactive({
          account: { enabled: true, syncInterval: 60000, storageWritePaused: false },
          isUnlocked: true,
          isSyncing: false,
          syncNow: syncNowMock,
        }) as any,
      );
      (settingsStore as Record<string, unknown>).settings = { syncProvider: 'none' };

      autoSync.cleanup();
      autoSync = useAutoSync();
      autoSync.setupAutoSync();

      await vi.advanceTimersByTimeAsync(600000);
      expect(executeSyncMock).not.toHaveBeenCalled();
      expect(syncNowMock).not.toHaveBeenCalled();
    });
  });
});
