import { computed } from 'vue';
import { useI18n } from 'vue-i18n';
import { notifyManualSyncCompleted } from 'src/composables/useAutoSync';
import { useToastWithHistory } from 'src/composables/useToastHistory';
import { resolveAppLocale } from 'src/models/locale';
import { formatCloudError, type CloudErrorContext } from 'src/services/cloud/cloud-error-format';
import { useCloudSyncStore } from 'src/stores/cloud-sync';
import { formatFileSize } from 'src/utils/format';

/**
 * Tsukuyomi Cloud 共享界面操作与格式化（供设置页与顶栏同步状态弹窗复用）。
 */
export function useCloudSyncActions() {
  const { t, locale } = useI18n();
  const cloudStore = useCloudSyncStore();
  const toast = useToastWithHistory();

  const storageSummaryText = computed(() =>
    t('syncUi.cloud.storageSummary', {
      used: formatFileSize(cloudStore.account?.storageUsedBytes ?? 0),
      quota: formatFileSize(cloudStore.account?.quotaBytes ?? 0),
      percent: cloudStore.storageUsagePercent,
    }),
  );

  function showCloudError(err: unknown, context: CloudErrorContext = 'sync'): void {
    console.error(`[cloud-sync] ${context} action failed:`, err);
    toast.add({
      severity: 'error',
      summary: t('syncUi.cloud.actionFailed'),
      detail: formatCloudError(err, resolveAppLocale(locale.value), context),
      life: 5000,
    });
  }

  async function syncNowWithToast(): Promise<void> {
    try {
      const res = await cloudStore.syncNow();
      notifyManualSyncCompleted();
      toast.add({
        severity: 'success',
        summary: t('syncUi.cloud.syncSucceeded'),
        detail: t('syncUi.cloud.syncSummary', {
          pulled: res.pulledCount,
          chapters: res.invalidatedChapters,
          pushed: res.pushedCount,
        }),
        life: 4000,
      });
    } catch (err) {
      showCloudError(err, 'sync');
    }
  }

  async function unlockVaultWithToast(
    password: string,
    rememberDeviceUnlock?: boolean,
  ): Promise<boolean> {
    try {
      await cloudStore.unlockLocally(password, rememberDeviceUnlock);
      void cloudStore.refreshAccountOverview().catch(() => undefined);
      return true;
    } catch (err) {
      showCloudError(err, 'unlock');
      return false;
    }
  }

  return {
    toast,
    storageSummaryText,
    showCloudError,
    syncNowWithToast,
    unlockVaultWithToast,
  };
}
