<template>
  <div class="space-y-4">
    <div
      v-if="cloudStore.account?.storageWritePaused"
      class="rounded-lg border border-red-500/40 bg-red-500/10 p-3 text-sm text-red-200"
    >
      {{ t('syncUi.cloud.breakerWarning') }}
    </div>

    <div class="flex flex-wrap items-center justify-between gap-2 text-sm">
      <div>
        <span class="font-medium">{{ cloudStore.account?.email }}</span>
        <span class="ml-2 text-xs text-surface-400">
          {{ t('syncUi.cloud.planLabel') }}: {{ cloudStore.account?.planName }}
        </span>
      </div>
      <div class="text-xs text-surface-400">
        {{ lastSyncText }}
      </div>
    </div>

    <div class="space-y-1">
      <div class="flex items-center justify-between text-xs text-surface-300">
        <span>{{ t('syncUi.cloud.storageLabel') }}</span>
        <span>{{ storageSummaryText }}</span>
      </div>
      <ProgressBar :value="cloudStore.storageUsagePercent" :show-value="false" class="h-2" />
    </div>

    <div class="flex flex-wrap gap-2">
      <Button
        icon="pi pi-cloud-upload"
        :loading="cloudStore.isSyncing"
        :label="t('syncUi.cloud.syncNowBtn')"
        @click="handleSyncNow"
      />
      <Button
        severity="secondary"
        icon="pi pi-refresh"
        :label="t('syncUi.cloud.refreshQuotaBtn')"
        @click="handleRefreshOverview"
      />
      <Button
        severity="secondary"
        icon="pi pi-lock"
        :label="t('syncUi.cloud.lockBtn')"
        @click="cloudStore.lockVault()"
      />
      <Button
        severity="secondary"
        icon="pi pi-key"
        :label="t('syncUi.cloud.changePasswordBtn')"
        @click="showChangePassword = !showChangePassword"
      />
      <Button
        severity="secondary"
        icon="pi pi-sign-out"
        :label="t('syncUi.cloud.logoutBtn')"
        @click="emit('logout', false)"
      />
      <Button
        severity="danger"
        outlined
        icon="pi pi-power-off"
        :label="t('syncUi.cloud.logoutAllBtn')"
        @click="emit('logout', true)"
      />
    </div>

    <div
      v-if="showChangePassword"
      class="rounded-lg border border-surface-700/60 bg-surface-900/40 p-3 space-y-3"
    >
      <div class="text-sm font-medium">{{ t('syncUi.cloud.changePasswordTitle') }}</div>
      <SettingsField :label="t('syncUi.cloud.currentPasswordLabel')">
        <Password
          v-model="currentPwdInput"
          class="w-full"
          input-class="w-full"
          :feedback="false"
          toggle-mask
        />
      </SettingsField>
      <SettingsField :label="t('syncUi.cloud.newPasswordLabel')">
        <Password v-model="nextPwdInput" class="w-full" input-class="w-full" toggle-mask />
      </SettingsField>
      <Button
        size="small"
        :loading="cloudStore.isBusy"
        :label="t('syncUi.cloud.changePasswordSubmit')"
        @click="handleChangePassword"
      />
    </div>

    <div v-if="cloudStore.sessions.length > 0" class="space-y-2 pt-2">
      <div class="text-xs font-medium text-surface-400">
        {{ t('syncUi.cloud.sessionsTitle') }}
      </div>
      <div
        v-for="sess in cloudStore.sessions"
        :key="sess.id"
        class="flex items-center justify-between rounded border border-surface-700/50 px-3 py-2 text-xs"
      >
        <div>
          <span class="font-medium">{{ sess.deviceName || sess.platform }}</span>
          <span v-if="sess.current" class="ml-2 text-primary-400">
            ({{ t('syncUi.cloud.currentDevice') }})
          </span>
        </div>
        <Button
          v-if="!sess.current"
          size="small"
          text
          severity="danger"
          :label="t('syncUi.cloud.revokeSession')"
          @click="handleRevokeSession(sess.id)"
        />
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, ref } from 'vue';
import Button from 'primevue/button';
import Password from 'primevue/password';
import ProgressBar from 'primevue/progressbar';
import { useI18n } from 'vue-i18n';
import SettingsField from 'src/components/settings/form/SettingsField.vue';
import { useToastWithHistory } from 'src/composables/useToastHistory';
import { useCloudSyncStore } from 'src/stores/cloud-sync';

const emit = defineEmits<{
  logout: [all: boolean];
}>();

const { t, locale } = useI18n();
const cloudStore = useCloudSyncStore();
const toast = useToastWithHistory();

const showChangePassword = ref(false);
const currentPwdInput = ref('');
const nextPwdInput = ref('');

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

const lastSyncText = computed(() => {
  const acc = cloudStore.account;
  if (!acc || !acc.lastSyncTime) return t('syncUi.cloud.neverSynced');
  return t('syncUi.cloud.lastSyncLabel', {
    time: new Date(acc.lastSyncTime).toLocaleString(locale.value),
    seq: acc.lastSyncedSeq,
  });
});

const storageSummaryText = computed(() =>
  t('syncUi.cloud.storageSummary', {
    used: formatBytes(cloudStore.account?.storageUsedBytes ?? 0),
    quota: formatBytes(cloudStore.account?.quotaBytes ?? 0),
    percent: cloudStore.storageUsagePercent,
  }),
);

function showError(err: unknown) {
  toast.add({
    severity: 'error',
    summary: t('syncUi.cloud.actionFailed'),
    detail: err instanceof Error ? err.message : String(err),
    life: 5000,
  });
}

async function handleSyncNow() {
  try {
    const res = await cloudStore.syncNow();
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
    showError(err);
  }
}

async function handleRefreshOverview() {
  try {
    await cloudStore.refreshAccountOverview();
  } catch (err) {
    showError(err);
  }
}

async function handleChangePassword() {
  try {
    await cloudStore.changeMasterPassword({
      currentMasterPassword: currentPwdInput.value,
      newMasterPassword: nextPwdInput.value,
    });
    currentPwdInput.value = '';
    nextPwdInput.value = '';
    showChangePassword.value = false;
    toast.add({
      severity: 'success',
      summary: t('syncUi.cloud.actionSucceeded'),
      detail: t('syncUi.cloud.passwordChanged'),
      life: 4000,
    });
  } catch (err) {
    showError(err);
  }
}

async function handleRevokeSession(sessionId: string) {
  try {
    await cloudStore.revokeSession(sessionId);
  } catch (err) {
    showError(err);
  }
}
</script>
