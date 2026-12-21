import { computed, ref } from 'vue';
import { resolveActiveSyncProvider, type SyncProvider } from 'src/models/sync';
import { useCloudSyncStore } from 'src/stores/cloud-sync';
import { useSettingsStore } from 'src/stores/settings';

export interface SyncProviderSwitchResult {
  switched: boolean;
  hadUncachedCloudData: boolean;
}

/**
 * N 选 1 同步方式协调 composable（`none` / `cloud` / `gist`）：
 * - 统一计算当前设备唯一生效的同步方式（兼容旧版本缺省自动推断）
 * - 切换时强制互斥停用旧方式并保留凭据；切离 Tsukuyomi Cloud 时锁定密钥、注销云端钩子并快照未缓存数据完整性标记
 */
export function useSyncProvider() {
  const settingsStore = useSettingsStore();
  const cloudStore = useCloudSyncStore();
  const isSwitching = ref(false);

  const activeProvider = computed<SyncProvider>(() =>
    resolveActiveSyncProvider({
      configured: settingsStore.settings?.syncProvider,
      cloudEnabled: Boolean(cloudStore.account?.enabled),
      gistEnabled: Boolean(settingsStore.gistSync.enabled),
    }),
  );

  const isSyncBusy = computed(
    () =>
      isSwitching.value ||
      settingsStore.isSyncing ||
      settingsStore.isRestoringSyncSnapshot ||
      cloudStore.isSyncing ||
      cloudStore.isHydratingExport ||
      cloudStore.isBusy,
  );

  const selectProvider = async (next: SyncProvider): Promise<SyncProviderSwitchResult> => {
    if (isSyncBusy.value) {
      return { switched: false, hadUncachedCloudData: false };
    }
    const alreadyConfigured =
      activeProvider.value === next && settingsStore.settings?.syncProvider === next;
    if (alreadyConfigured) {
      return { switched: false, hadUncachedCloudData: false };
    }

    isSwitching.value = true;
    try {
      let hadUncachedCloudData = false;

      if (next === 'none') {
        if (settingsStore.gistSync.enabled) {
          await settingsStore.setGistSyncEnabled(false);
        }
        if (cloudStore.account?.enabled || cloudStore.isUnlocked) {
          const res = await cloudStore.deactivateForProviderSwitch();
          hadUncachedCloudData = res.hadUncachedCloudData;
        }
        await settingsStore.setSyncProvider('none');
        return { switched: true, hadUncachedCloudData };
      }

      if (next === 'cloud') {
        if (settingsStore.gistSync.enabled) {
          await settingsStore.setGistSyncEnabled(false);
        }
        await cloudStore.activateForProviderSwitch();
        await settingsStore.setSyncProvider('cloud');
        return { switched: true, hadUncachedCloudData: false };
      }

      // next === 'gist'
      if (cloudStore.account?.enabled || cloudStore.isUnlocked) {
        const res = await cloudStore.deactivateForProviderSwitch();
        hadUncachedCloudData = res.hadUncachedCloudData;
      }
      await settingsStore.setGistSyncEnabled(true);
      await settingsStore.setSyncProvider('gist');
      return { switched: true, hadUncachedCloudData };
    } finally {
      isSwitching.value = false;
    }
  };

  return {
    activeProvider,
    isSwitching,
    isSyncBusy,
    selectProvider,
  };
}
