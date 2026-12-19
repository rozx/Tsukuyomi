<script setup lang="ts">
/**
 * 同步状态面板的内容部分。从 SyncStatusPanel 里拆出来，
 * 方便在桌面 Popover 和手机 MobileBottomSheet 里复用同一套渲染。
 * 所有状态（syncStatus、remoteStats、进度、恢复对话框等）都留在这里，
 * 由父面板通过 slot 引用，这样就不需要把 props / emits 链到顶层。
 */
import { computed, inject, onMounted, onUnmounted, ref, watch } from 'vue';
import { useRouter } from 'vue-router';
import Button from 'primevue/button';
import ProgressBar from 'primevue/progressbar';
import CloudSyncStatusContent from 'src/components/sync/CloudSyncStatusContent.vue';
import ForceSyncToggle from 'src/components/sync/ForceSyncToggle.vue';
import SyncNextTime from 'src/components/sync/SyncNextTime.vue';
import SyncPendingList from 'src/components/sync/SyncPendingList.vue';
import SyncRestoreDialog from 'src/components/sync/SyncRestoreDialog.vue';
import { SyncPanelCloseKey } from 'src/components/sync/sync-panel-injection';
import { useSettingsStore } from 'src/stores/settings';
import { useAIModelsStore } from 'src/stores/ai-models';
import { useBooksStore } from 'src/stores/books';
import { useUiStore } from 'src/stores/ui';
import { useToastWithHistory } from 'src/composables/useToastHistory';
import { formatRelativeTime } from 'src/utils/format';
import { useGistSync } from 'src/composables/useGistUploadWithConflictCheck';
import { useForceSync } from 'src/composables/useForceSync';
import { useSyncStatusDisplay } from 'src/composables/useSyncPendingChanges';
import type { RestorableItem } from 'src/services/sync-data-service';
import { useI18n } from 'vue-i18n';

const { t } = useI18n();
const router = useRouter();

const settingsStore = useSettingsStore();
const aiModelsStore = useAIModelsStore();
const booksStore = useBooksStore();
const uiStore = useUiStore();
const toast = useToastWithHistory();

const isPhone = computed(() => uiStore.deviceType === 'phone');
/** 桌面：hp 外壳的标题 / 滚动正文 / 底部；手机：抽屉内的普通纵向排列 */
const layout = computed(() =>
  isPhone.value
    ? {
        root: 'flex flex-col space-y-4',
        scroll: 'space-y-3 max-w-full min-w-0',
        foot: 'flex flex-col gap-3 pt-2 border-t border-white/10',
      }
    : { root: 'hp-panel', scroll: 'hp-scroll space-y-3 min-w-0', foot: 'hp-foot' },
);

// 驱动相对时间显示的定时刷新（并在标签页重新可见时立即刷新）
const nowMs = ref(Date.now());
let nowTimer: ReturnType<typeof setInterval> | null = null;
const refreshNowMs = () => {
  nowMs.value = Date.now();
};
const handleVisibilityChange = () => {
  if (document.visibilityState === 'visible') {
    refreshNowMs();
  }
};
onMounted(() => {
  nowTimer = setInterval(refreshNowMs, 10_000);
  document.addEventListener('visibilitychange', handleVisibilityChange);
});
onUnmounted(() => {
  if (nowTimer) {
    clearInterval(nowTimer);
    nowTimer = null;
  }
  document.removeEventListener('visibilitychange', handleVisibilityChange);
});

// SyncStatusBody 需要可写的 isSyncing（以便内部触发/取消 Gist 同步）, 因此单独保留。
// 只读的同步状态指示器、nextSyncTime、pendingItems 走共享 composable。
const isSyncing = computed({
  get: () => settingsStore.isSyncing,
  set: (value: boolean) => settingsStore.setSyncing(value),
});
const isRestoringRevision = computed(() => settingsStore.isRestoringSyncSnapshot);

const {
  activeProvider,
  gistSync,
  pendingCount,
  hasPendingChanges,
  pendingItems,
  syncStatus,
  nextSyncTime,
} = useSyncStatusDisplay({
  disabled: 'text-moon/50',
  syncing: 'text-primary',
  pending: 'text-amber-300',
  synced: 'text-green-500',
  unsynced: 'text-moon/70',
});

watch(nextSyncTime, refreshNowMs);

const MAX_DETAIL_ITEMS = 8;
const visiblePendingItems = computed(() => pendingItems.value.slice(0, MAX_DETAIL_ITEMS));
const hiddenPendingCount = computed(() =>
  Math.max(0, pendingItems.value.length - MAX_DETAIL_ITEMS),
);

const remoteStats = ref<{
  booksCount: number;
  aiModelsCount: number;
} | null>(null);

const { sync, restoreDeletedItems } = useGistSync();
const { confirmAndForceSync } = useForceSync();

// 强制推送模式状态（从 settingsStore 驱动）
const forceMode = computed(() => settingsStore.forceSyncMode.active);

// 父 SyncStatusPanel 通过 provide 注入的关闭回调；
// 弹确认对话框或跳转路由前调用，避免 Popover/BottomSheet 挡住交互链路
const closePanel = inject(SyncPanelCloseKey, undefined);

const openSyncSettings = () => {
  closePanel?.();
  void router.push({ path: '/settings', query: { tab: 'sync' } });
};

const triggerForceSync = () => {
  if (isRestoringRevision.value) {
    return;
  }

  const onBeforeConfirm = closePanel ? () => closePanel() : undefined;
  void confirmAndForceSync(onBeforeConfirm ? { onBeforeConfirm } : {});
};

const showRestoreDialog = ref(false);
const restorableItems = ref<RestorableItem[]>([]);
const selectedRestoreItems = ref<string[]>([]);

const resetRestoreDialogState = () => {
  showRestoreDialog.value = false;
  restorableItems.value = [];
  selectedRestoreItems.value = [];
};

watch(isRestoringRevision, (restoring) => {
  if (restoring) {
    resetRestoreDialogState();
  }
});

// 关闭（含遮罩 / X 按钮）时也走 skip 流程，避免下次再打开时残留上次的 items
const handleRestoreDialogVisibleChange = (next: boolean) => {
  if (isRestoringRevision.value) {
    resetRestoreDialogState();
    return;
  }

  if (!next && showRestoreDialog.value) {
    skipRestore();
  } else {
    showRestoreDialog.value = next;
  }
};

const syncData = async () => {
  if (isRestoringRevision.value) {
    return;
  }

  const config = gistSync.value;
  if (!config.enabled || !config.syncParams.username || !config.secret) {
    toast.add({
      severity: 'warn',
      summary: t('syncUi.panel.syncFailed'),
      detail: t('syncUi.panel.configureFirst'),
      life: 3000,
    });
    return;
  }

  const items = await sync();

  if (items.length > 0) {
    restorableItems.value = items;
    selectedRestoreItems.value = [];
    showRestoreDialog.value = true;
  }

  remoteStats.value = {
    booksCount: booksStore.books.length,
    aiModelsCount: aiModelsStore.models.length,
  };
};

const confirmRestore = async () => {
  if (isRestoringRevision.value) {
    resetRestoreDialogState();
    return;
  }

  const itemsToRestore = restorableItems.value.filter((item) =>
    selectedRestoreItems.value.includes(item.id),
  );

  if (itemsToRestore.length > 0) {
    await restoreDeletedItems(itemsToRestore);
    remoteStats.value = {
      booksCount: booksStore.books.length,
      aiModelsCount: aiModelsStore.models.length,
    };
  }

  resetRestoreDialogState();
};

const skipRestore = () => {
  if (isRestoringRevision.value) {
    resetRestoreDialogState();
    return;
  }

  resetRestoreDialogState();

  toast.add({
    severity: 'info',
    summary: t('syncUi.panel.restoreSkipped'),
    detail: t('syncUi.panel.restoreSkippedDetail'),
    life: 3000,
  });
};

const syncProgress = computed(() => settingsStore.syncProgress);

const syncStageLabel = computed(() => {
  const stage = syncProgress.value.stage;
  return stage ? t(`syncUi.panel.stage.${stage}`) : '';
});

// 以下 computed 把模板里剩余的 && / 三元收敛进来，进一步压低模板圈复杂度
const showProgress = computed(() => isSyncing.value && !!syncProgress.value.stage);
const showRemote = computed(
  () => gistSync.value.enabled && gistSync.value.lastSyncTime > 0 && remoteStats.value !== null,
);
const syncButtonDisabled = computed(
  () => !gistSync.value.enabled || isSyncing.value || isRestoringRevision.value,
);
const syncButtonLabel = computed(() =>
  t(forceMode.value ? 'syncUi.panel.forcePush' : 'syncUi.panel.sync'),
);
const syncButtonSeverity = computed<'danger' | 'primary'>(() =>
  forceMode.value ? 'danger' : 'primary',
);
const onSyncButtonClick = () => {
  if (forceMode.value) triggerForceSync();
  else syncData();
};
</script>

<template>
  <!-- 桌面用 header 弹层外壳（hp-*，与任务、消息弹层一致）；手机抽屉自带标题 -->
  <div :class="layout.root">
    <div v-if="!isPhone" class="hp-head">
      <span class="hp-title">{{ t('syncUi.panel.title') }}</span>
      <span class="hp-meta">{{ syncStatus.label }}</span>
      <span class="hp-spacer" />
      <i :class="[syncStatus.icon, syncStatus.color]" aria-hidden="true" />
    </div>
    <div v-else class="flex items-center justify-between pb-2 border-b border-white/10">
      <span class="text-xs text-moon/60">{{ t('syncUi.panel.currentStatus') }}</span>
      <span class="flex items-center gap-2 text-xs text-moon/90">
        <i :class="[syncStatus.icon, syncStatus.color]" />
        <span>{{ syncStatus.label }}</span>
      </span>
    </div>

    <!-- 未启用同步 -->
    <template v-if="activeProvider === 'none'">
      <div :class="layout.scroll">
        <div>
          <p class="text-sm text-moon/80">{{ t('syncUi.panel.disabled') }}</p>
          <p class="text-xs text-moon/50 mt-1">{{ t('syncUi.panel.enableHint') }}</p>
        </div>
      </div>

      <div :class="layout.foot">
        <Button
          :label="t('syncUi.panel.openSettings')"
          icon="pi pi-cog"
          severity="secondary"
          class="w-full"
          @click="openSyncSettings"
        />
      </div>
    </template>

    <!-- Tsukuyomi Cloud 模式 -->
    <CloudSyncStatusContent
      v-else-if="activeProvider === 'cloud'"
      :now-ms="nowMs"
      :pending-count="pendingCount"
      :has-pending-changes="hasPendingChanges"
      :visible-pending-items="visiblePendingItems"
      :hidden-pending-count="hiddenPendingCount"
      :next-sync-time="nextSyncTime"
      :layout="layout"
      @open-settings="openSyncSettings"
    />

    <!-- GitHub Gist 模式 -->
    <template v-else>
      <div :class="layout.scroll">
        <div>
          <label class="text-xs text-moon/60">{{ t('syncUi.panel.lastSync') }}</label>
          <p class="text-sm text-moon/90 mt-1">
            {{ formatRelativeTime(gistSync.lastSyncTime, nowMs, settingsStore.uiLocale) }}
          </p>
        </div>

        <SyncNextTime :enabled="gistSync.enabled" :next-sync-time="nextSyncTime" :now-ms="nowMs" />

        <div v-if="showProgress" class="pt-2 border-t border-white/10">
          <div class="flex items-center justify-between mb-2">
            <span class="text-xs text-moon/70">{{ t('syncUi.panel.overallProgress') }}</span>
            <span class="text-xs text-moon/50 tabular-nums">{{ syncProgress.percentage }}%</span>
          </div>
          <ProgressBar
            :value="syncProgress.percentage"
            :show-value="false"
            style="height: 6px"
            class="sync-progress-bar"
            :aria-label="t('syncUi.panel.overallProgress')"
          />
          <p class="text-xs text-moon/70 mt-2">{{ syncStageLabel }}</p>
          <p class="text-xs text-moon/50 mt-1 break-words" :title="syncProgress.message">
            {{ syncProgress.message }}
          </p>
        </div>

        <SyncPendingList
          :enabled="gistSync.enabled"
          :has-pending-changes="hasPendingChanges"
          :pending-count="pendingCount"
          :visible-pending-items="visiblePendingItems"
          :hidden-pending-count="hiddenPendingCount"
        />

        <div v-if="showRemote" class="pt-2 border-t border-white/10 space-y-2">
          <label class="text-xs text-moon/60">{{ t('syncUi.panel.remoteData') }}</label>
          <div class="flex items-center gap-2">
            <i class="pi pi-book text-sm text-moon/70" />
            <span class="text-sm text-moon/90">
              {{ t('syncUi.panel.books', { count: remoteStats!.booksCount }) }}
            </span>
          </div>
          <div class="flex items-center gap-2">
            <i class="pi pi-cog text-sm text-moon/70" />
            <span class="text-sm text-moon/90">
              {{ t('syncUi.panel.aiModels', { count: remoteStats!.aiModelsCount }) }}
            </span>
          </div>
        </div>
      </div>

      <div :class="layout.foot">
        <ForceSyncToggle :disabled="syncButtonDisabled" />
        <Button
          :label="syncButtonLabel"
          icon="pi pi-sync"
          :severity="syncButtonSeverity"
          class="w-full"
          :disabled="syncButtonDisabled"
          :loading="isSyncing"
          @click="onSyncButtonClick"
        />
      </div>
    </template>
  </div>

  <SyncRestoreDialog
    :visible="showRestoreDialog"
    :restorable-items="restorableItems"
    :selected-restore-items="selectedRestoreItems"
    :is-restoring-revision="isRestoringRevision"
    :now-ms="nowMs"
    @update:visible="handleRestoreDialogVisibleChange"
    @update:selected-restore-items="selectedRestoreItems = $event"
    @skip="skipRestore"
    @confirm="confirmRestore"
  />
</template>

<style scoped>
.sync-progress-bar {
  background: rgba(255, 255, 255, 0.1);
  border-radius: 3px;
}

.sync-progress-bar :deep(.p-progressbar-value) {
  background: var(--p-primary-color);
  border-radius: 3px;
  transition: width 400ms ease-out;
}

@media (prefers-reduced-motion: reduce) {
  .sync-progress-bar :deep(.p-progressbar-value) {
    transition: none;
  }
}
</style>
