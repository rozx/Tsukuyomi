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

    it('再次打开网页且距上次同步已超过间隔时（Cloud）应立即补跑同步并更新下次同步时间', async () => {
      const CloudSyncStoreModule = await import('src/stores/cloud-sync');
      const baseNow = new Date('2026-12-19T05:40:00Z').getTime();
      vi.setSystemTime(baseNow);

      const syncNowMock = mock(() => {
        cloudStore.account.lastSyncTime = Date.now();
        return Promise.resolve({
          latestSeq: 2786,
          pulledCount: 0,
          invalidatedChapters: 0,
          pushedCount: 0,
        });
      });
      const cloudStore = reactive({
        account: {
          enabled: true,
          syncInterval: 300_000,
          storageWritePaused: false,
          // 40 分钟前同步过（间隔 5 分钟，已逾期 35 分钟）
          lastSyncTime: baseNow - 40 * 60_000,
        },
        isUnlocked: true,
        isSyncing: false,
        syncNow: syncNowMock,
      });
      spyOn(CloudSyncStoreModule, 'useCloudSyncStore').mockReturnValue(cloudStore as never);
      (settingsStore as Record<string, unknown>).settings = { syncProvider: 'cloud' };

      autoSync.cleanup();
      autoSync = useAutoSync();
      autoSync.setupAutoSync();

      // 立即补跑（delay = 0）
      await vi.advanceTimersByTimeAsync(0);
      expect(syncNowMock).toHaveBeenCalledTimes(1);
      expect(cloudStore.account.lastSyncTime).toBe(baseNow);
      expect(autoSync.scheduledNextSyncTime.value).toBe(baseNow + 300_000);

      // 之后按正常间隔 5 分钟再次触发
      await vi.advanceTimersByTimeAsync(300_000);
      expect(syncNowMock).toHaveBeenCalledTimes(2);
      expect(autoSync.scheduledNextSyncTime.value).toBe(baseNow + 600_000);
    });

    it('再次打开网页且距上次同步已超过间隔时（Gist）也应立即补跑并更新下次同步时间', async () => {
      const baseNow = new Date('2026-12-19T05:40:00Z').getTime();
      vi.setSystemTime(baseNow);
      settingsStore.gistSync.lastSyncTime = baseNow - 40 * 60_000;
      settingsStore.gistSync.syncInterval = 300_000;

      autoSync.setupAutoSync();
      await vi.advanceTimersByTimeAsync(0);

      expect(executeSyncMock).toHaveBeenCalledTimes(1);
      expect(autoSync.scheduledNextSyncTime.value).toBe(baseNow + 300_000);
    });

    it('逾期补跑失败时仍应将下次同步时间推进到下一轮间隔，而不是停留在过去', async () => {
      const CloudSyncStoreModule = await import('src/stores/cloud-sync');
      const consoleErrorSpy = spyOn(console, 'error').mockImplementation(() => {});
      const baseNow = new Date('2026-12-19T05:40:00Z').getTime();
      vi.setSystemTime(baseNow);

      const syncNowMock = mock(() => Promise.reject(new Error('network offline')));
      const cloudStore = reactive({
        account: {
          enabled: true,
          syncInterval: 300_000,
          storageWritePaused: false,
          lastSyncTime: baseNow - 40 * 60_000,
        },
        isUnlocked: true,
        isSyncing: false,
        syncNow: syncNowMock,
      });
      spyOn(CloudSyncStoreModule, 'useCloudSyncStore').mockReturnValue(cloudStore as never);
      (settingsStore as Record<string, unknown>).settings = { syncProvider: 'cloud' };

      autoSync.cleanup();
      autoSync = useAutoSync();
      autoSync.setupAutoSync();

      await vi.advanceTimersByTimeAsync(0);
      expect(syncNowMock).toHaveBeenCalledTimes(1);
      // lastSyncTime 未推进，但 scheduledNextSyncTime 已推进为 now + interval
      expect(cloudStore.account.lastSyncTime).toBe(baseNow - 40 * 60_000);
      expect(autoSync.scheduledNextSyncTime.value).toBe(baseNow + 300_000);
      expect(consoleErrorSpy).toHaveBeenCalled();

      // 5 分钟后再次重试
      await vi.advanceTimersByTimeAsync(300_000);
      expect(syncNowMock).toHaveBeenCalledTimes(2);
      expect(autoSync.scheduledNextSyncTime.value).toBe(baseNow + 600_000);
    });

    it('再次打开网页但尚未到期时，应按剩余时间触发而非重等一整个间隔', async () => {
      const CloudSyncStoreModule = await import('src/stores/cloud-sync');
      const baseNow = new Date('2026-12-19T05:40:00Z').getTime();
      vi.setSystemTime(baseNow);

      const syncNowMock = mock(() => {
        cloudStore.account.lastSyncTime = Date.now();
        return Promise.resolve({
          latestSeq: 10,
          pulledCount: 0,
          invalidatedChapters: 0,
          pushedCount: 0,
        });
      });
      const cloudStore = reactive({
        account: {
          enabled: true,
          syncInterval: 300_000,
          storageWritePaused: false,
          // 2 分钟前同步过，还剩 3 分钟
          lastSyncTime: baseNow - 120_000,
        },
        isUnlocked: true,
        isSyncing: false,
        syncNow: syncNowMock,
      });
      spyOn(CloudSyncStoreModule, 'useCloudSyncStore').mockReturnValue(cloudStore as never);
      (settingsStore as Record<string, unknown>).settings = { syncProvider: 'cloud' };

      autoSync.cleanup();
      autoSync = useAutoSync();
      autoSync.setupAutoSync();

      expect(autoSync.scheduledNextSyncTime.value).toBe(baseNow + 180_000);
      await vi.advanceTimersByTimeAsync(179_000);
      expect(syncNowMock).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(1_000);
      expect(syncNowMock).toHaveBeenCalledTimes(1);
      expect(autoSync.scheduledNextSyncTime.value).toBe(baseNow + 180_000 + 300_000);
    });

    it('标签页从后台/休眠恢复可见且已过计划时刻时，应立即补跑并刷新下次同步时间', async () => {
      const CloudSyncStoreModule = await import('src/stores/cloud-sync');
      const baseNow = new Date('2026-12-19T05:00:00Z').getTime();
      vi.setSystemTime(baseNow);

      const syncNowMock = mock(() => {
        cloudStore.account.lastSyncTime = Date.now();
        return Promise.resolve({
          latestSeq: 11,
          pulledCount: 0,
          invalidatedChapters: 0,
          pushedCount: 0,
        });
      });
      const cloudStore = reactive({
        account: {
          enabled: true,
          syncInterval: 300_000,
          storageWritePaused: false,
          lastSyncTime: baseNow,
        },
        isUnlocked: true,
        isSyncing: false,
        syncNow: syncNowMock,
      });
      spyOn(CloudSyncStoreModule, 'useCloudSyncStore').mockReturnValue(cloudStore as never);
      (settingsStore as Record<string, unknown>).settings = { syncProvider: 'cloud' };

      // 在 Node 环境模拟最小 document/window 事件目标
      const docListeners = new Map<string, Set<() => void>>();
      const winListeners = new Map<string, Set<() => void>>();
      const fakeDoc = {
        visibilityState: 'hidden',
        addEventListener: (type: string, fn: () => void) => {
          const set = docListeners.get(type) ?? new Set();
          set.add(fn);
          docListeners.set(type, set);
        },
        removeEventListener: (type: string, fn: () => void) => {
          docListeners.get(type)?.delete(fn);
        },
      };
      const fakeWin = {
        addEventListener: (type: string, fn: () => void) => {
          const set = winListeners.get(type) ?? new Set();
          set.add(fn);
          winListeners.set(type, set);
        },
        removeEventListener: (type: string, fn: () => void) => {
          winListeners.get(type)?.delete(fn);
        },
      };
      const origDoc = globalThis.document;
      const origWin = globalThis.window;
      Object.defineProperty(globalThis, 'document', { value: fakeDoc, configurable: true });
      Object.defineProperty(globalThis, 'window', { value: fakeWin, configurable: true });

      try {
        autoSync.cleanup();
        autoSync = useAutoSync();
        autoSync.setupAutoSync();

        expect(autoSync.scheduledNextSyncTime.value).toBe(baseNow + 300_000);

        // 模拟设备休眠 40 分钟：墙钟前进 40 分钟但 setTimeout 被系统挂起未触发
        const wokeAt = baseNow + 40 * 60_000;
        vi.setSystemTime(wokeAt);
        fakeDoc.visibilityState = 'visible';
        for (const fn of docListeners.get('visibilitychange') ?? []) fn();

        await vi.advanceTimersByTimeAsync(0);
        expect(syncNowMock).toHaveBeenCalledTimes(1);
        expect(cloudStore.account.lastSyncTime).toBe(wokeAt);
        expect(autoSync.scheduledNextSyncTime.value).toBe(wokeAt + 300_000);
      } finally {
        autoSync.cleanup();
        Object.defineProperty(globalThis, 'document', { value: origDoc, configurable: true });
        Object.defineProperty(globalThis, 'window', { value: origWin, configurable: true });
      }
    });

    it('手动同步完成后调用 rescheduleAutoSyncIfActive 仅在调度器激活时顺延下次同步时间', async () => {
      const baseNow = new Date('2026-12-19T05:00:00Z').getTime();
      vi.setSystemTime(baseNow);
      settingsStore.gistSync.lastSyncTime = baseNow;
      settingsStore.gistSync.syncInterval = 300_000;

      // 未启动调度器时为 no-op，不泄露定时器
      autoSync.rescheduleAutoSyncIfActive();
      expect(autoSync.scheduledNextSyncTime.value).toBeNull();

      // 启动调度器后，过 2 分钟手动同步 -> 顺延至 now + 5m
      autoSync.setupAutoSync();
      expect(autoSync.scheduledNextSyncTime.value).toBe(baseNow + 300_000);
      await vi.advanceTimersByTimeAsync(120_000);
      settingsStore.gistSync.lastSyncTime = Date.now();
      autoSync.rescheduleAutoSyncIfActive();

      expect(autoSync.scheduledNextSyncTime.value).toBe(baseNow + 120_000 + 300_000);
      await vi.advanceTimersByTimeAsync(180_000);
      expect(executeSyncMock).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(120_000);
      expect(executeSyncMock).toHaveBeenCalledTimes(1);
    });

    it('上次同步时间晚于当前系统时间（时钟回拨）时，等待时长应夹紧在 syncInterval 内', async () => {
      const baseNow = new Date('2026-12-19T05:00:00Z').getTime();
      vi.setSystemTime(baseNow);
      // 模拟时钟回拨 2 小时：lastSyncTime 位于「未来」
      settingsStore.gistSync.lastSyncTime = baseNow + 2 * 60 * 60_000;
      settingsStore.gistSync.syncInterval = 300_000;

      autoSync.setupAutoSync();
      expect(autoSync.scheduledNextSyncTime.value).toBe(baseNow + 300_000);

      await vi.advanceTimersByTimeAsync(300_000);
      expect(executeSyncMock).toHaveBeenCalledTimes(1);
    });

    it('离线补跑失败后网络恢复（online）应立即重试，且在途同步期间锁定不续约', async () => {
      const CloudSyncStoreModule = await import('src/stores/cloud-sync');
      spyOn(console, 'error').mockImplementation(() => {});
      const baseNow = new Date('2026-12-19T05:40:00Z').getTime();
      vi.setSystemTime(baseNow);

      const secondSync: { resolve: (() => void) | null } = { resolve: null };
      let attempt = 0;
      const syncNowMock = mock(() => {
        attempt += 1;
        if (attempt === 1) {
          return Promise.reject(new Error('offline'));
        }
        return new Promise((resolve) => {
          secondSync.resolve = () => {
            cloudStore.account.lastSyncTime = Date.now();
            resolve({ latestSeq: 12, pulledCount: 0, invalidatedChapters: 0, pushedCount: 0 });
          };
        });
      });

      const cloudStore = reactive({
        account: {
          enabled: true,
          syncInterval: 300_000,
          storageWritePaused: false,
          lastSyncTime: baseNow - 40 * 60_000,
        },
        isUnlocked: true,
        isSyncing: false,
        syncNow: syncNowMock,
      });
      spyOn(CloudSyncStoreModule, 'useCloudSyncStore').mockReturnValue(cloudStore as never);
      (settingsStore as Record<string, unknown>).settings = { syncProvider: 'cloud' };

      const winListeners = new Map<string, Set<() => void>>();
      const fakeWin = {
        addEventListener: (type: string, fn: () => void) => {
          const set = winListeners.get(type) ?? new Set();
          set.add(fn);
          winListeners.set(type, set);
        },
        removeEventListener: (type: string, fn: () => void) => {
          winListeners.get(type)?.delete(fn);
        },
      };
      const origWin = globalThis.window;
      Object.defineProperty(globalThis, 'window', { value: fakeWin, configurable: true });

      try {
        autoSync.cleanup();
        autoSync = useAutoSync();
        autoSync.setupAutoSync();

        // 首次逾期补跑失败 -> 计划顺延至 baseNow + 5m
        await vi.advanceTimersByTimeAsync(0);
        expect(syncNowMock).toHaveBeenCalledTimes(1);
        expect(autoSync.scheduledNextSyncTime.value).toBe(baseNow + 300_000);

        // 10 秒后恢复联网 -> 立即触发重试
        await vi.advanceTimersByTimeAsync(10_000);
        for (const fn of winListeners.get('online') ?? []) fn();
        await vi.advanceTimersByTimeAsync(0);
        expect(syncNowMock).toHaveBeenCalledTimes(2);

        // 在途同步尚未结束时用户主动锁定 -> 不应续约下一轮定时器
        cloudStore.isUnlocked = false;
        await nextTick();
        expect(autoSync.scheduledNextSyncTime.value).toBeNull();

        secondSync.resolve?.();
        await Promise.resolve();
        await nextTick();
        expect(autoSync.scheduledNextSyncTime.value).toBeNull();

        await vi.advanceTimersByTimeAsync(600_000);
        expect(syncNowMock).toHaveBeenCalledTimes(2);
      } finally {
        autoSync.cleanup();
        Object.defineProperty(globalThis, 'window', { value: origWin, configurable: true });
      }
    });

    it('首次 setupAutoSync 前的早期解锁不抢跑补同步；初始化完成后手动解锁应立即逾期补跑', async () => {
      const CloudSyncStoreModule = await import('src/stores/cloud-sync');
      const baseNow = new Date('2026-12-19T05:40:00Z').getTime();
      vi.setSystemTime(baseNow);

      const syncNowMock = mock(() => {
        cloudStore.account.lastSyncTime = Date.now();
        return Promise.resolve({
          latestSeq: 20,
          pulledCount: 0,
          invalidatedChapters: 0,
          pushedCount: 0,
        });
      });
      const cloudStore = reactive({
        account: {
          enabled: true,
          syncInterval: 300_000,
          storageWritePaused: false,
          lastSyncTime: baseNow - 40 * 60_000,
        },
        isUnlocked: false,
        isSyncing: false,
        syncNow: syncNowMock,
      });
      spyOn(CloudSyncStoreModule, 'useCloudSyncStore').mockReturnValue(cloudStore as never);
      (settingsStore as Record<string, unknown>).settings = { syncProvider: 'cloud' };

      autoSync.cleanup();
      autoSync = useAutoSync();

      // MainLayout 尚未完成初始加载并调用 setupAutoSync：此时早期状态变化不应抢跑同步
      cloudStore.isUnlocked = true;
      await nextTick();
      await vi.advanceTimersByTimeAsync(0);
      expect(syncNowMock).not.toHaveBeenCalled();

      // 恢复锁定态并完成首次 setupAutoSync（标记初始化完成）
      cloudStore.isUnlocked = false;
      await nextTick();
      autoSync.setupAutoSync();
      expect(autoSync.scheduledNextSyncTime.value).toBeNull();

      // 用户稍后输入主密码解锁：watch 立即触发逾期补跑并刷新下次同步时间
      cloudStore.isUnlocked = true;
      await nextTick();
      await vi.advanceTimersByTimeAsync(0);
      expect(syncNowMock).toHaveBeenCalledTimes(1);
      expect(autoSync.scheduledNextSyncTime.value).toBe(baseNow + 300_000);
    });
  });
});
