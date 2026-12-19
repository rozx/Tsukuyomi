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
      <SettingsField
        :label="t('syncUi.cloud.newPasswordLabel')"
        :hint="t('syncUi.cloud.passwordRuleHint')"
      >
        <Password v-model="nextPwdInput" class="w-full" input-class="w-full" toggle-mask />
        <p v-if="nextPwdValidationError" class="mt-1 text-xs text-amber-400">
          {{ nextPwdValidationError }}
        </p>
      </SettingsField>
      <Button
        size="small"
        :loading="cloudStore.isBusy"
        :label="t('syncUi.cloud.changePasswordSubmit')"
        @click="handleChangePassword"
      />
    </div>

    <!-- 隐私与 API 密钥同步（仅作用于 Cloud Sync，不影响 Gist 同步） -->
    <div class="rounded-lg border border-surface-700/60 bg-surface-900/30 p-3 space-y-3">
      <div class="text-xs font-medium text-surface-300">
        {{ t('syncUi.cloud.privacyTitle') }}
      </div>
      <SettingsToggleRow
        :model-value="cloudStore.syncApiKeys"
        :label="t('syncUi.cloud.syncApiKeysLabel')"
        :hint="t('syncUi.cloud.syncApiKeysHint')"
        :disabled="cloudStore.isSyncing"
        @update:model-value="handleToggleSyncApiKeys"
      />
      <div class="flex flex-wrap gap-2">
        <Button
          size="small"
          severity="warn"
          outlined
          icon="pi pi-eraser"
          :disabled="cloudStore.isSyncing"
          :label="t('syncUi.cloud.purgeApiKeysBtn')"
          @click="showPurgeApiKeysConfirm = !showPurgeApiKeysConfirm"
        />
      </div>
      <div
        v-if="showPurgeApiKeysConfirm"
        class="rounded border border-amber-500/40 bg-amber-500/10 p-3 space-y-2.5 text-xs"
      >
        <div class="font-medium text-amber-300">
          {{ t('syncUi.cloud.purgeApiKeysConfirmTitle') }}
        </div>
        <p class="text-surface-300 leading-relaxed">
          {{ t('syncUi.cloud.purgeApiKeysConfirmDesc') }}
        </p>
        <div class="flex flex-wrap gap-2">
          <Button
            size="small"
            severity="warn"
            :loading="cloudStore.isSyncing"
            :label="t('syncUi.cloud.purgeApiKeysConfirmBtn')"
            @click="handlePurgeRemoteApiKeys"
          />
          <Button
            size="small"
            severity="secondary"
            text
            :label="t('syncUi.cloud.cancelBtn')"
            @click="showPurgeApiKeysConfirm = false"
          />
        </div>
      </div>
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

    <!-- 云端自助清理与账号注销（仅影响云端，绝不删除本机数据） -->
    <div class="rounded-lg border border-red-500/30 bg-red-500/5 p-3 space-y-3">
      <div class="space-y-1">
        <div class="text-xs font-medium text-red-300">
          {{ t('syncUi.cloud.dangerTitle') }}
        </div>
        <p class="text-xs text-surface-400 leading-relaxed">
          {{ t('syncUi.cloud.dangerDesc') }}
        </p>
      </div>
      <div class="flex flex-wrap gap-2">
        <Button
          size="small"
          severity="danger"
          outlined
          icon="pi pi-trash"
          :disabled="cloudStore.isBusy || cloudStore.isSyncing"
          :label="t('syncUi.cloud.clearVaultBtn')"
          @click="toggleDangerAction('clear')"
        />
        <Button
          size="small"
          severity="danger"
          outlined
          icon="pi pi-user-minus"
          :disabled="cloudStore.isBusy || cloudStore.isSyncing"
          :label="t('syncUi.cloud.deleteAccountBtn')"
          @click="toggleDangerAction('delete')"
        />
      </div>
      <div
        v-if="activeDangerAction"
        class="rounded border border-red-500/40 bg-surface-950/60 p-3 space-y-3 text-xs"
      >
        <div class="font-medium text-red-300">
          {{
            activeDangerAction === 'clear'
              ? t('syncUi.cloud.clearVaultConfirmTitle')
              : t('syncUi.cloud.deleteAccountConfirmTitle')
          }}
        </div>
        <p class="text-surface-300 leading-relaxed">
          {{
            activeDangerAction === 'clear'
              ? t('syncUi.cloud.clearVaultConfirmDesc')
              : t('syncUi.cloud.deleteAccountConfirmDesc')
          }}
        </p>
        <SettingsField :label="t('syncUi.cloud.currentPasswordLabel')">
          <Password
            v-model="dangerPasswordInput"
            class="w-full"
            input-class="w-full"
            :feedback="false"
            toggle-mask
          />
        </SettingsField>
        <div class="flex flex-wrap gap-2">
          <Button
            size="small"
            severity="danger"
            :loading="cloudStore.isBusy"
            :label="
              activeDangerAction === 'clear'
                ? t('syncUi.cloud.clearVaultConfirmBtn')
                : t('syncUi.cloud.deleteAccountConfirmBtn')
            "
            @click="handleConfirmDangerAction"
          />
          <Button
            size="small"
            severity="secondary"
            text
            :label="t('syncUi.cloud.cancelBtn')"
            @click="closeDangerPanel"
          />
        </div>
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
import SettingsToggleRow from 'src/components/settings/form/SettingsToggleRow.vue';
import { useToastWithHistory } from 'src/composables/useToastHistory';
import {
  getMasterPasswordReasonI18nKey,
  validateMasterPassword,
} from 'src/services/cloud/cloud-password';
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

const showPurgeApiKeysConfirm = ref(false);
const activeDangerAction = ref<'clear' | 'delete' | null>(null);
const dangerPasswordInput = ref('');

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

const nextPwdValidationError = computed(() => {
  if (!nextPwdInput.value) return '';
  const check = validateMasterPassword(nextPwdInput.value);
  return check.valid ? '' : t(getMasterPasswordReasonI18nKey(check.reason));
});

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
  const check = validateMasterPassword(nextPwdInput.value);
  if (!check.valid) {
    showError(new Error(t(getMasterPasswordReasonI18nKey(check.reason))));
    return;
  }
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

async function handleToggleSyncApiKeys(enabled: boolean) {
  try {
    await cloudStore.setSyncApiKeys(enabled);
    toast.add({
      severity: 'info',
      summary: t('syncUi.cloud.actionSucceeded'),
      detail: enabled
        ? t('syncUi.cloud.syncApiKeysUpdatedOn')
        : t('syncUi.cloud.syncApiKeysUpdatedOff'),
      life: 4000,
    });
  } catch (err) {
    showError(err);
  }
}

async function handlePurgeRemoteApiKeys() {
  try {
    await cloudStore.purgeRemoteApiKeys();
    showPurgeApiKeysConfirm.value = false;
    toast.add({
      severity: 'success',
      summary: t('syncUi.cloud.actionSucceeded'),
      detail: t('syncUi.cloud.purgeApiKeysSuccess'),
      life: 4500,
    });
  } catch (err) {
    showError(err);
  }
}

function toggleDangerAction(action: 'clear' | 'delete') {
  if (activeDangerAction.value === action) {
    closeDangerPanel();
    return;
  }
  activeDangerAction.value = action;
  dangerPasswordInput.value = '';
}

function closeDangerPanel() {
  activeDangerAction.value = null;
  dangerPasswordInput.value = '';
}

async function handleConfirmDangerAction() {
  if (!activeDangerAction.value) return;
  if (!dangerPasswordInput.value) {
    showError(new Error(t('syncUi.cloud.currentPasswordRequired')));
    return;
  }
  const action = activeDangerAction.value;
  try {
    if (action === 'clear') {
      await cloudStore.clearRemoteVault(dangerPasswordInput.value);
      closeDangerPanel();
      toast.add({
        severity: 'success',
        summary: t('syncUi.cloud.actionSucceeded'),
        detail: t('syncUi.cloud.clearVaultSuccess'),
        life: 4500,
      });
    } else {
      await cloudStore.deleteAccount(dangerPasswordInput.value);
      closeDangerPanel();
      toast.add({
        severity: 'success',
        summary: t('syncUi.cloud.actionSucceeded'),
        detail: t('syncUi.cloud.deleteAccountSuccess'),
        life: 4500,
      });
    }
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
