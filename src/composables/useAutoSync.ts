import { computed, watch } from 'vue';
import { resolveActiveSyncProvider, type SyncProvider } from 'src/models/sync';
import { useCloudSyncStore } from 'src/stores/cloud-sync';
import { useSettingsStore } from 'src/stores/settings';
import { useSyncExecutor } from 'src/composables/useSyncExecutor';
import { translateText } from 'src/i18n/translate';

// 单例状态（在模块级别共享）
let autoSyncInterval: ReturnType<typeof setInterval> | null = null;

// 单例 watch 清理函数
let watchStopHandle: (() => void) | null = null;

// 同步锁，防止并发同步
let syncLock = false;

/**
 * 自动同步 composable（单例模式）
 * 按当前唯一激活的同步方式（N 选 1：`none` / `cloud` / `gist`）调度定时同步。
 */
export function useAutoSync() {
  const settingsStore = useSettingsStore();
  const cloudStore = useCloudSyncStore();
  const { executeSync } = useSyncExecutor();

  const activeProvider = computed<SyncProvider>(() =>
    resolveActiveSyncProvider({
      configured: settingsStore.settings?.syncProvider,
      cloudEnabled: Boolean(cloudStore.account?.enabled),
      gistEnabled: Boolean(settingsStore.gistSync.enabled),
    }),
  );

  const performGistAutoSync = async () => {
    const config = settingsStore.gistSync;
    if (
      !config.enabled ||
      !config.syncParams.gistId ||
      !config.syncParams.username ||
      !config.secret
    ) {
      return;
    }

    if (settingsStore.isRestoringSyncSnapshot) {
      console.warn('[useAutoSync] 修订版本恢复进行中，跳过此次自动同步');
      return;
    }

    // 使用同步锁防止并发同步（双重检查）
    if (syncLock || settingsStore.isSyncing) {
      console.warn('[useAutoSync] 同步已在进行中，跳过此次自动同步');
      return;
    }

    syncLock = true;
    try {
      settingsStore.setSyncing(true);

      await executeSync({
        messagePrefix: translateText(settingsStore.uiLocale, 'syncUi.actions.autoPrefix'),
        isManualRetrieval: false,
        onError: (summary, detail) => {
          console.error(`[useAutoSync] ${summary}: ${detail}`);
        },
      });
    } catch (error) {
      const errorMsg = error instanceof Error ? error.message : '自动同步时发生未知错误';
      console.error('[useAutoSync] 自动同步异常:', errorMsg, error);
      settingsStore.resetSyncProgress();
    } finally {
      settingsStore.setSyncing(false);
      syncLock = false;
    }
  };

  const performCloudAutoSync = async () => {
    const account = cloudStore.account;
    if (!account?.enabled || !cloudStore.isUnlocked || account.storageWritePaused) {
      return;
    }
    if (syncLock || cloudStore.isSyncing || cloudStore.isBusy) {
      console.warn('[useAutoSync] 云同步已在进行中，跳过此次自动同步');
      return;
    }

    syncLock = true;
    try {
      await cloudStore.syncNow();
    } catch (error) {
      const errorMsg = error instanceof Error ? error.message : '自动云同步时发生未知错误';
      console.error('[useAutoSync] 自动云同步异常:', errorMsg, error);
    } finally {
      syncLock = false;
    }
  };

  /**
   * 执行自动同步
   * 使用同步锁确保不会并发执行，并严格仅触发当前激活的同步方式
   */
  const performAutoSync = async () => {
    if (activeProvider.value === 'gist') {
      await performGistAutoSync();
      return;
    }
    if (activeProvider.value === 'cloud') {
      await performCloudAutoSync();
    }
  };

  /**
   * 设置自动同步定时器
   */
  const setupAutoSync = () => {
    // 清除现有定时器
    if (autoSyncInterval) {
      clearInterval(autoSyncInterval);
      autoSyncInterval = null;
    }

    const provider = activeProvider.value;
    if (provider === 'gist') {
      const config = settingsStore.gistSync;
      if (config.enabled && config.syncInterval > 0) {
        autoSyncInterval = setInterval(() => {
          void performAutoSync();
        }, config.syncInterval);
      }
      return;
    }

    if (provider === 'cloud') {
      const account = cloudStore.account;
      const interval = account?.syncInterval ?? 0;
      if (
        account?.enabled &&
        cloudStore.isUnlocked &&
        !account.storageWritePaused &&
        interval > 0
      ) {
        autoSyncInterval = setInterval(() => {
          void performAutoSync();
        }, interval);
      }
    }
  };

  /**
   * 停止自动同步
   */
  const stopAutoSync = () => {
    if (autoSyncInterval) {
      clearInterval(autoSyncInterval);
      autoSyncInterval = null;
    }
  };

  /**
   * 清理所有资源（用于应用卸载时）
   */
  const cleanup = () => {
    stopAutoSync();
    if (watchStopHandle) {
      watchStopHandle();
      watchStopHandle = null;
    }
    syncLock = false;
  };

  // 只在第一次调用时设置 watch（单例模式）。
  // 只看决定定时器的关键字段：同步时间戳、已知哈希等高频更新不重置定时器。
  if (!watchStopHandle) {
    watchStopHandle = watch(
      () => [
        activeProvider.value,
        settingsStore.gistSync.enabled,
        settingsStore.gistSync.syncInterval,
        cloudStore.isUnlocked,
        cloudStore.account?.enabled ?? false,
        cloudStore.account?.syncInterval ?? 0,
        cloudStore.account?.storageWritePaused ?? false,
      ],
      () => {
        setupAutoSync();
      },
    );
  }

  return {
    setupAutoSync,
    stopAutoSync,
    cleanup,
    performAutoSync, // 暴露用于手动触发
  };
}
