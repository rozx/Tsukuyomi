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

    <div class="space-y-3 pt-2 border-t border-white/10">
      <SettingsToggleRow
        input-id="cloud-remember-device-unlock"
        :label="t('syncUi.cloud.rememberDeviceLabel')"
        :hint="t('syncUi.cloud.rememberDeviceHint')"
        :model-value="rememberDeviceUnlock"
        :disabled="cloudStore.isBusy"
        @update:model-value="handleRememberDeviceToggle"
      />
      <SettingsToggleRow
        input-id="cloud-auto-sync-enabled"
        :label="t('syncUi.settings.autoSync')"
        :model-value="autoSyncEnabled"
        :disabled="cloudStore.isSyncing"
        @update:model-value="handleAutoSyncToggle"
      />
      <SettingsField
        v-if="autoSyncEnabled"
        :label="t('syncUi.settings.interval')"
        input-id="cloud-sync-interval"
        :hint="t('syncUi.settings.intervalHint', { minutes: syncIntervalMinutes })"
      >
        <InputNumber
          input-id="cloud-sync-interval"
          :model-value="syncIntervalMinutes"
          :min="1"
          :max="1440"
          show-buttons
          button-layout="horizontal"
          class="w-40"
          :disabled="cloudStore.isSyncing"
          @update:model-value="handleSyncIntervalChange"
        />
      </SettingsField>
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
import { computed, ref, watch } from 'vue';
import Button from 'primevue/button';
import InputNumber from 'primevue/inputnumber';
import Password from 'primevue/password';
import ProgressBar from 'primevue/progressbar';
import { useI18n } from 'vue-i18n';
import SettingsField from 'src/components/settings/form/SettingsField.vue';
import SettingsToggleRow from 'src/components/settings/form/SettingsToggleRow.vue';
import { useCloudSyncActions } from 'src/composables/useCloudSyncActions';
import { useCloudSyncStore } from 'src/stores/cloud-sync';

const emit = defineEmits<{
  logout: [all: boolean];
}>();

const { t, locale } = useI18n();
const cloudStore = useCloudSyncStore();
const { toast, storageSummaryText, showCloudError, syncNowWithToast } = useCloudSyncActions();

const showChangePassword = ref(false);
const currentPwdInput = ref('');
const nextPwdInput = ref('');

const rememberDeviceUnlock = computed(() => cloudStore.account?.rememberDeviceUnlock ?? true);

async function handleRememberDeviceToggle(enabled: boolean) {
  await cloudStore.setRememberDeviceUnlock(enabled);
}

const resolveIntervalMinutes = (intervalMs: number | undefined): number =>
  intervalMs && intervalMs > 0 ? Math.max(1, Math.floor(intervalMs / 60_000)) : 5;

const autoSyncEnabled = ref((cloudStore.account?.syncInterval ?? 0) > 0);
const syncIntervalMinutes = ref(resolveIntervalMinutes(cloudStore.account?.syncInterval));

watch(
  () => cloudStore.account?.syncInterval,
  (interval) => {
    autoSyncEnabled.value = (interval ?? 0) > 0;
    if (interval && interval > 0) {
      syncIntervalMinutes.value = resolveIntervalMinutes(interval);
    }
  },
);

async function handleAutoSyncToggle(enabled: boolean) {
  autoSyncEnabled.value = enabled;
  await cloudStore.setSyncInterval(enabled ? syncIntervalMinutes.value * 60_000 : 0);
}

async function handleSyncIntervalChange(value: number | null) {
  const minutes = Math.min(1440, Math.max(1, Number(value) || 5));
  syncIntervalMinutes.value = minutes;
  if (autoSyncEnabled.value) {
    await cloudStore.setSyncInterval(minutes * 60_000);
  }
}

const lastSyncText = computed(() => {
  const acc = cloudStore.account;
  if (!acc || !acc.lastSyncTime) return t('syncUi.cloud.neverSynced');
  return t('syncUi.cloud.lastSyncLabel', {
    time: new Date(acc.lastSyncTime).toLocaleString(locale.value),
    seq: acc.lastSyncedSeq,
  });
});

const handleSyncNow = () => syncNowWithToast();

async function handleRefreshOverview() {
  try {
    await cloudStore.refreshAccountOverview();
  } catch (err) {
    showCloudError(err);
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
    showCloudError(err);
  }
}

async function handleRevokeSession(sessionId: string) {
  try {
    await cloudStore.revokeSession(sessionId);
  } catch (err) {
    showCloudError(err);
  }
}
</script>
