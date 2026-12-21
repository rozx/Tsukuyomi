import { computed, readonly, ref, watch } from 'vue';
import { resolveActiveSyncProvider, type SyncProvider } from 'src/models/sync';
import { useCloudSyncStore } from 'src/stores/cloud-sync';
import { useSettingsStore } from 'src/stores/settings';
import { useSyncExecutor } from 'src/composables/useSyncExecutor';
import { translateText } from 'src/i18n/translate';

// `setTimeout` 最大安全延迟（32 位有符号整数上限，约 24.8 天）
const MAX_TIMEOUT_MS = 2_147_483_647;

// 单例状态（在模块级别共享）
let autoSyncTimer: ReturnType<typeof setTimeout> | null = null;

// 单例 watch 清理函数
let watchStopHandle: (() => void) | null = null;

// 页面生命周期监听清理函数（visibilitychange / pageshow / online）
let lifecycleCleanup: (() => void) | null = null;

// 同步锁，防止并发同步
let syncLock = false;

// 调度器初始化、活跃标记与代际号：
// - hasInitialized 在 MainLayout 完成本地 Store 加载并首次调用 setupAutoSync 后置为 true，
//   防止子组件（如设置页 CloudSyncPanel）提前触发云解锁导致在书库/模型加载完毕前抢跑补同步；
// - scheduleGeneration 用于在停止/锁库/切方式后丢弃在途同步结束后的续约调度。
let hasInitialized = false;
let isSchedulerActive = false;
let scheduleGeneration = 0;
let scheduledRunGen: number | null = null;
let lastAttemptFailed = false;
let activeRescheduleFromNow: (() => void) | null = null;

// 响应式计划状态：供顶栏和同步状态面板展示真实的下次自动同步时间
const scheduledNextSyncTime = ref<number | null>(null);
const scheduledProvider = ref<SyncProvider>('none');

/**
 * 只读读取自动同步调度器的计划状态（不注册任何 watch 或定时器副作用），
 * 供顶栏和同步状态面板在无副作用前提下与 `useAutoSync` 保持单一事实来源。
 */
export function useAutoSyncScheduleState() {
  return {
    scheduledNextSyncTime: readonly(scheduledNextSyncTime),
    scheduledProvider: readonly(scheduledProvider),
  };
}

/**
 * 通知自动同步调度器：一次手动同步刚成功完成。
 * 仅在调度器已激活时顺延下次自动同步时刻；未激活时为空操作，不产生任何副作用。
 */
export function notifyManualSyncCompleted(): void {
  if (!isSchedulerActive || !activeRescheduleFromNow) return;
  activeRescheduleFromNow();
}

interface ActiveScheduleSpec {
  provider: 'cloud' | 'gist';
  interval: number;
  lastSyncTime: number;
}

interface SetupAutoSyncOptions {
  /** 为 true 时无视 lastSyncTime，直接从当前时刻顺延一个完整 interval（用于手动同步完成后重置）。 */
  resetFromNow?: boolean;
}

function clearTimer(): void {
  if (autoSyncTimer !== null) {
    clearTimeout(autoSyncTimer);
    autoSyncTimer = null;
  }
}

function removeLifecycleListeners(): void {
  if (lifecycleCleanup) {
    lifecycleCleanup();
    lifecycleCleanup = null;
  }
}

function resetSchedulerState(): void {
  clearTimer();
  isSchedulerActive = false;
  activeRescheduleFromNow = null;
  scheduleGeneration += 1;
  scheduledRunGen = null;
  lastAttemptFailed = false;
  removeLifecycleListeners();
  scheduledProvider.value = 'none';
  scheduledNextSyncTime.value = null;
}

function computeInitialScheduleDelay(
  spec: ActiveScheduleSpec,
  now: number,
  resetFromNow: boolean,
): number {
  if (resetFromNow || spec.lastSyncTime <= 0) {
    return spec.interval;
  }
  const dueAt = spec.lastSyncTime + spec.interval;
  if (dueAt <= now) {
    return 0;
  }
  return Math.min(dueAt - now, spec.interval);
}

function registerLifecycleListeners(
  onReconcile: (options?: { retryOnFailure?: boolean }) => void,
): void {
  if (lifecycleCleanup) return;
  const cleanups: Array<() => void> = [];

  if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
    const onVisibilityChange = () => {
      if (document.visibilityState === 'visible') {
        onReconcile();
      }
    };
    document.addEventListener('visibilitychange', onVisibilityChange);
    cleanups.push(() => document.removeEventListener('visibilitychange', onVisibilityChange));
  }

  if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    const onPageShow = () => onReconcile();
    const onOnline = () => onReconcile({ retryOnFailure: true });
    window.addEventListener('pageshow', onPageShow);
    window.addEventListener('online', onOnline);
    cleanups.push(() => {
      window.removeEventListener('pageshow', onPageShow);
      window.removeEventListener('online', onOnline);
    });
  }

  if (cleanups.length > 0) {
    lifecycleCleanup = () => {
      for (const fn of cleanups) fn();
    };
  }
}

/**
 * 自动同步 composable（单例模式）
 * 按当前唯一激活的同步方式（N 选 1：`none` / `cloud` / `gist`）调度定时同步，
 * 并在重新打开页面、从后台/休眠恢复可见或离线恢复联网时自动对账与逾期补跑。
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

  const getActiveScheduleSpec = (): ActiveScheduleSpec | null => {
    const provider = activeProvider.value;
    if (provider === 'gist') {
      const config = settingsStore.gistSync;
      if (config.enabled && config.syncInterval > 0) {
        return {
          provider: 'gist',
          interval: config.syncInterval,
          lastSyncTime: config.lastSyncTime ?? 0,
        };
      }
      return null;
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
        return {
          provider: 'cloud',
          interval,
          lastSyncTime: account.lastSyncTime ?? 0,
        };
      }
    }

    return null;
  };

  const performGistAutoSync = async (): Promise<boolean> => {
    const config = settingsStore.gistSync;
    if (
      !config.enabled ||
      !config.syncParams.gistId ||
      !config.syncParams.username ||
      !config.secret
    ) {
      return true;
    }

    if (settingsStore.isRestoringSyncSnapshot) {
      console.warn('[useAutoSync] 修订版本恢复进行中，跳过此次自动同步');
      return true;
    }

    // 使用同步锁防止并发同步（双重检查）
    if (syncLock || settingsStore.isSyncing) {
      console.warn('[useAutoSync] 同步已在进行中，跳过此次自动同步');
      return true;
    }

    syncLock = true;
    try {
      settingsStore.setSyncing(true);

      const result = await executeSync({
        messagePrefix: translateText(settingsStore.uiLocale, 'syncUi.actions.autoPrefix'),
        isManualRetrieval: false,
        onError: (summary, detail) => {
          console.error(`[useAutoSync] ${summary}: ${detail}`);
        },
      });
      return result?.success !== false;
    } catch (error) {
      const errorMsg = error instanceof Error ? error.message : '自动同步时发生未知错误';
      console.error('[useAutoSync] 自动同步异常:', errorMsg, error);
      settingsStore.resetSyncProgress();
      return false;
    } finally {
      settingsStore.setSyncing(false);
      syncLock = false;
    }
  };

  const performCloudAutoSync = async (): Promise<boolean> => {
    const account = cloudStore.account;
    if (!account?.enabled || !cloudStore.isUnlocked || account.storageWritePaused) {
      return true;
    }
    if (syncLock || cloudStore.isSyncing || cloudStore.isHydratingExport || cloudStore.isBusy) {
      console.warn('[useAutoSync] 云同步或导出补齐已在进行中，跳过此次自动同步');
      return true;
    }

    syncLock = true;
    try {
      await cloudStore.syncNow();
      return true;
    } catch (error) {
      const errorMsg = error instanceof Error ? error.message : '自动云同步时发生未知错误';
      console.error('[useAutoSync] 自动云同步异常:', errorMsg, error);
      return false;
    } finally {
      syncLock = false;
    }
  };

  /**
   * 执行自动同步
   * 使用同步锁确保不会并发执行，并严格仅触发当前激活的同步方式
   */
  const performAutoSync = async (): Promise<boolean> => {
    if (activeProvider.value === 'gist') {
      return performGistAutoSync();
    }
    if (activeProvider.value === 'cloud') {
      return performCloudAutoSync();
    }
    return true;
  };

  const armTimer = (spec: ActiveScheduleSpec, delayMs: number, targetTime: number, gen: number) => {
    clearTimer();
    scheduledProvider.value = spec.provider;
    scheduledNextSyncTime.value = targetTime;
    const clampedDelay = Math.min(Math.max(0, delayMs), MAX_TIMEOUT_MS);
    autoSyncTimer = setTimeout(() => {
      autoSyncTimer = null;
      void runScheduledAutoSync(gen);
    }, clampedDelay);
  };

  const runScheduledAutoSync = async (gen: number) => {
    if (gen !== scheduleGeneration || !isSchedulerActive) return;
    scheduledRunGen = gen;
    let ok = true;
    try {
      ok = await performAutoSync();
    } finally {
      if (scheduledRunGen === gen) {
        scheduledRunGen = null;
      }
    }

    if (gen !== scheduleGeneration || !isSchedulerActive) return;
    lastAttemptFailed = !ok;

    const latestSpec = getActiveScheduleSpec();
    if (!latestSpec) {
      resetSchedulerState();
      return;
    }

    const now = Date.now();
    armTimer(latestSpec, latestSpec.interval, now + latestSpec.interval, gen);
  };

  const reconcileAutoSyncTimer = (options?: { retryOnFailure?: boolean }) => {
    if (!isSchedulerActive || scheduledRunGen !== null) return;
    const spec = getActiveScheduleSpec();
    if (!spec) {
      resetSchedulerState();
      return;
    }

    const now = Date.now();
    const target = scheduledNextSyncTime.value;
    if (target === null) {
      setupAutoSync();
      return;
    }

    if ((options?.retryOnFailure && lastAttemptFailed) || target <= now) {
      // 挂起/休眠期间已越过计划时刻，或离线失败后恢复联网：立即补跑
      scheduleGeneration += 1;
      armTimer(spec, 0, now, scheduleGeneration);
      return;
    }

    // 尚未到期，但操作系统休眠可能导致单调时钟滞后于真实挂钟，按剩余挂钟时间重设定时器
    const remaining = Math.min(target - now, spec.interval);
    scheduleGeneration += 1;
    armTimer(spec, remaining, now + remaining, scheduleGeneration);
  };

  /**
   * 设置自动同步定时器
   * - 若距上次同步已超过同步间隔（如重新打开网页或解锁密文库），立即安排补跑；
   * - 若尚未到期，按剩余时间调度并夹紧至 interval 以避免系统时钟回拨拖长等待；
   * - 若从未同步过或显式传入 `resetFromNow`，从当前时刻起等待一个完整 interval。
   */
  const setupAutoSync = (options?: SetupAutoSyncOptions) => {
    hasInitialized = true;
    clearTimer();

    const spec = getActiveScheduleSpec();
    if (!spec) {
      resetSchedulerState();
      return;
    }

    isSchedulerActive = true;
    activeRescheduleFromNow = () => setupAutoSync({ resetFromNow: true });
    registerLifecycleListeners(reconcileAutoSyncTimer);

    // 若当前已有调度触发的自动同步正在执行，不再额外重入；待本轮结束后按最新配置续约
    if (scheduledRunGen === scheduleGeneration && !options?.resetFromNow) {
      scheduledProvider.value = spec.provider;
      return;
    }

    scheduleGeneration += 1;
    const gen = scheduleGeneration;
    const now = Date.now();
    const resetFromNow = Boolean(options?.resetFromNow);
    if (resetFromNow || spec.lastSyncTime <= 0) {
      lastAttemptFailed = false;
    }
    const delay = computeInitialScheduleDelay(spec, now, resetFromNow);
    armTimer(spec, delay, now + delay, gen);
  };

  /**
   * 若自动同步调度器当前处于激活状态，从当前时刻起顺延一个完整间隔（供手动同步成功后调用）。
   * 调度器未激活时为无副作用空操作，避免在独立组件场景或单测中意外启动定时器。
   */
  const rescheduleAutoSyncIfActive = () => {
    notifyManualSyncCompleted();
  };

  /**
   * 停止自动同步
   */
  const stopAutoSync = () => {
    resetSchedulerState();
  };

  /**
   * 清理所有资源（用于应用卸载时）
   */
  const cleanup = () => {
    resetSchedulerState();
    hasInitialized = false;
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
        if (!hasInitialized) return;
        setupAutoSync();
      },
    );
  }

  return {
    setupAutoSync,
    rescheduleAutoSyncIfActive,
    stopAutoSync,
    cleanup,
    performAutoSync, // 暴露用于手动触发
    scheduledNextSyncTime: readonly(scheduledNextSyncTime),
  };
}
