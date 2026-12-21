<template>
  <div :class="layout.scroll">
    <!-- 未登录 -->
    <template v-if="!cloudStore.isLoggedIn">
      <div class="space-y-1">
        <p class="text-sm font-medium text-moon/90">{{ t('syncUi.provider.cloudTitle') }}</p>
        <p class="text-xs text-moon/60">{{ t('syncUi.panel.cloudNotSignedIn') }}</p>
      </div>
    </template>

    <!-- 已登录但未解锁 -->
    <template v-else-if="!cloudStore.isUnlocked">
      <div class="space-y-2">
        <div class="flex items-center justify-between gap-2 text-xs">
          <span class="font-medium text-moon/90 truncate">{{ cloudStore.account?.email }}</span>
          <span class="text-moon/50 shrink-0">{{ t('syncUi.provider.cloudTitle') }}</span>
        </div>
        <p class="text-xs text-moon/60">{{ t('syncUi.panel.cloudLockedHint') }}</p>
        <Password
          v-model="unlockPassword"
          class="w-full"
          input-class="w-full"
          :feedback="false"
          toggle-mask
          :placeholder="t('syncUi.cloud.passwordPlaceholder')"
          @keyup.enter="handleUnlock"
        />
      </div>
    </template>

    <!-- 已解锁 -->
    <template v-else>
      <div
        v-if="cloudStore.account?.storageWritePaused"
        class="rounded-md border border-red-500/40 bg-red-500/10 p-2.5 text-xs text-red-200"
      >
        {{ t('syncUi.cloud.breakerWarning') }}
      </div>

      <div
        v-if="cloudStore.lastError"
        role="alert"
        class="rounded-md border border-red-500/40 bg-red-500/10 p-2.5 text-xs text-red-200"
      >
        {{ cloudStore.lastError }}
      </div>

      <div class="flex items-center justify-between gap-2 text-xs">
        <span class="font-medium text-moon/90 truncate">{{ cloudStore.account?.email }}</span>
        <span class="text-moon/50 shrink-0">
          {{ t('syncUi.panel.cursorLabel', { seq: cloudStore.account?.lastSyncedSeq ?? 0 }) }}
        </span>
      </div>

      <div class="space-y-1">
        <div class="flex items-center justify-between text-xs text-moon/60">
          <span>{{ t('syncUi.cloud.storageLabel') }}</span>
          <span class="tabular-nums">{{ storageSummaryText }}</span>
        </div>
        <ProgressBar :value="cloudStore.storageUsagePercent" :show-value="false" class="h-1.5" />
      </div>

      <div>
        <label class="text-xs text-moon/60">{{ t('syncUi.panel.lastSync') }}</label>
        <p class="text-sm text-moon/90 mt-1">
          {{
            formatRelativeTime(cloudStore.account?.lastSyncTime ?? 0, nowMs, settingsStore.uiLocale)
          }}
        </p>
      </div>

      <SyncNextTime :enabled="true" :next-sync-time="nextSyncTime" :now-ms="nowMs" />

      <SyncPendingList
        :enabled="true"
        :has-pending-changes="hasPendingChanges"
        :pending-count="pendingCount"
        :visible-pending-items="visiblePendingItems"
        :hidden-pending-count="hiddenPendingCount"
      />
    </template>
  </div>

  <div :class="layout.foot">
    <template v-if="!cloudStore.isLoggedIn">
      <Button
        :label="t('syncUi.panel.goToCloudLogin')"
        icon="pi pi-sign-in"
        class="w-full"
        @click="emit('openSettings')"
      />
    </template>

    <template v-else-if="!cloudStore.isUnlocked">
      <Button
        :label="t('syncUi.cloud.unlockBtn')"
        icon="pi pi-lock-open"
        class="w-full"
        :loading="cloudStore.isBusy"
        :disabled="!unlockPassword"
        @click="handleUnlock"
      />
      <Button
        :label="t('syncUi.panel.settingsBtn')"
        icon="pi pi-cog"
        severity="secondary"
        text
        size="small"
        class="w-full"
        @click="emit('openSettings')"
      />
    </template>

    <template v-else>
      <Button
        :label="t('syncUi.cloud.syncNowBtn')"
        icon="pi pi-cloud-upload"
        class="w-full"
        :disabled="cloudStore.isSyncing || cloudStore.isHydratingExport"
        :loading="cloudStore.isSyncing && !cloudStore.isHydratingExport"
        @click="syncNowWithToast"
      />
      <div class="flex items-center gap-2">
        <Button
          :label="t('syncUi.cloud.lockBtn')"
          icon="pi pi-lock"
          severity="secondary"
          outlined
          size="small"
          class="flex-1"
          :disabled="cloudStore.isSyncing || cloudStore.isHydratingExport"
          @click="cloudStore.lockVault()"
        />
        <Button
          :label="t('syncUi.panel.settingsBtn')"
          icon="pi pi-cog"
          severity="secondary"
          text
          size="small"
          class="flex-1"
          @click="emit('openSettings')"
        />
      </div>
    </template>
  </div>
</template>

<script setup lang="ts">
import { ref } from 'vue';
import Button from 'primevue/button';
import Password from 'primevue/password';
import ProgressBar from 'primevue/progressbar';
import { useI18n } from 'vue-i18n';
import SyncNextTime from 'src/components/sync/SyncNextTime.vue';
import SyncPendingList from 'src/components/sync/SyncPendingList.vue';
import { useCloudSyncActions } from 'src/composables/useCloudSyncActions';
import type { PendingChangeItem } from 'src/composables/useSyncPendingChanges';
import { useCloudSyncStore } from 'src/stores/cloud-sync';
import { useSettingsStore } from 'src/stores/settings';
import { formatRelativeTime } from 'src/utils/format';

defineProps<{
  nowMs: number;
  pendingCount: number;
  hasPendingChanges: boolean;
  visiblePendingItems: PendingChangeItem[];
  hiddenPendingCount: number;
  nextSyncTime: number | null;
  layout: { root: string; scroll: string; foot: string };
}>();

const emit = defineEmits<{
  openSettings: [];
}>();

const { t } = useI18n();
const cloudStore = useCloudSyncStore();
const settingsStore = useSettingsStore();
const { storageSummaryText, syncNowWithToast, unlockVaultWithToast } = useCloudSyncActions();

const unlockPassword = ref('');

async function handleUnlock() {
  if (!unlockPassword.value) return;
  if (await unlockVaultWithToast(unlockPassword.value)) {
    unlockPassword.value = '';
  }
}
</script>
