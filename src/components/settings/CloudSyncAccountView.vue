<template>
  <div class="space-y-4">
    <div
      v-if="cloudStore.account?.storageWritePaused"
      class="rounded-lg border border-red-500/40 bg-red-500/10 p-3 text-sm text-red-200"
    >
      {{ t('syncUi.cloud.breakerWarning') }}
    </div>

    <div
      v-if="cloudStore.lastError"
      role="alert"
      class="rounded-lg border border-red-500/40 bg-red-500/10 p-3 text-sm text-red-200"
    >
      {{ cloudStore.lastError }}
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
        :loading="syncNowLoading"
        :disabled="cacheAllDisabled"
        :label="t('syncUi.cloud.syncNowBtn')"
        @click="handleSyncNow"
      />
      <Button
        severity="secondary"
        icon="pi pi-cloud-download"
        :loading="cloudStore.isHydratingExport"
        :disabled="cacheAllDisabled"
        :label="t('syncUi.cloud.cacheAllBtn')"
        data-testid="cloud-cache-all-btn"
        @click="handleCacheAllLocal"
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
      v-if="cacheProgress"
      class="space-y-1.5 rounded-lg border border-primary-500/30 bg-primary-500/10 p-3"
      role="status"
      aria-live="polite"
      data-testid="cloud-cache-all-progress"
    >
      <ProgressBar
        :value="cacheProgressValue"
        :mode="cacheProgressMode"
        :show-value="false"
        style="height: 0.375rem"
      />
      <p class="text-xs text-moon/85">{{ cacheProgressText }}</p>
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
        input-id="cloud-sync-api-keys"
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
import { computed, ref, watch } from 'vue';
import Button from 'primevue/button';
import InputNumber from 'primevue/inputnumber';
import Password from 'primevue/password';
import ProgressBar from 'primevue/progressbar';
import { useI18n } from 'vue-i18n';
import SettingsField from 'src/components/settings/form/SettingsField.vue';
import SettingsToggleRow from 'src/components/settings/form/SettingsToggleRow.vue';
import {
  computeCloudHydrationProgressPercent,
  formatCloudHydrationProgressText,
} from 'src/composables/useCloudIncompletePrompt';
import { useCloudSyncActions } from 'src/composables/useCloudSyncActions';
import type { CloudExportHydrationProgress } from 'src/models/cloud-sync';
import {
  getMasterPasswordReasonI18nKey,
  validateMasterPassword,
} from 'src/services/cloud/cloud-password';
import { useBooksStore } from 'src/stores/books';
import { useCloudSyncStore } from 'src/stores/cloud-sync';
import { LocalizedError } from 'src/utils/localized-error';

const emit = defineEmits<{
  logout: [all: boolean];
}>();

const { t, locale } = useI18n();
const booksStore = useBooksStore();
const cloudStore = useCloudSyncStore();
const { toast, storageSummaryText, showCloudError, syncNowWithToast } = useCloudSyncActions();

const cacheProgress = ref<CloudExportHydrationProgress | null>(null);
const syncNowLoading = computed(() => cloudStore.isSyncing && !cloudStore.isHydratingExport);
const cacheAllDisabled = computed(
  () => cloudStore.isSyncing || cloudStore.isBusy || cloudStore.isHydratingExport,
);
const cacheProgressPercent = computed(() =>
  computeCloudHydrationProgressPercent(cacheProgress.value),
);
const cacheProgressValue = computed(() => cacheProgressPercent.value ?? undefined);
const cacheProgressMode = computed(() =>
  cacheProgressPercent.value === null ? 'indeterminate' : 'determinate',
);
const cacheProgressText = computed(() => formatCloudHydrationProgressText(cacheProgress.value, t));

const showChangePassword = ref(false);
const currentPwdInput = ref('');
const nextPwdInput = ref('');

const showPurgeApiKeysConfirm = ref(false);
const activeDangerAction = ref<'clear' | 'delete' | null>(null);
const dangerPasswordInput = ref('');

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

const handleSyncNow = () => syncNowWithToast();

async function handleCacheAllLocal() {
  if (cloudStore.isHydratingExport || cloudStore.isSyncing || cloudStore.isBusy) return;
  cacheProgress.value = { phase: 'checking', completed: 0, total: booksStore.books.length };
  try {
    const res = await cloudStore.hydrateAllCloudDataToLocal(booksStore.books, (p) => {
      cacheProgress.value = p;
    });
    const chapters = res.hydratedChapterIds.size;
    const memories = res.hydratedMemoryBookIds.size;
    toast.add({
      severity: 'success',
      summary: t('syncUi.cloud.cacheAllSucceeded'),
      detail:
        chapters === 0 && memories === 0
          ? t('syncUi.cloud.cacheAllAlreadyComplete')
          : t('syncUi.cloud.cacheAllSummary', { chapters, memories }),
      life: 4500,
    });
  } catch (err) {
    showCloudError(err);
  } finally {
    cacheProgress.value = null;
  }
}

async function handleRefreshOverview() {
  try {
    await cloudStore.refreshAccountOverview();
  } catch (err) {
    showCloudError(err);
  }
}

async function handleChangePassword() {
  const check = validateMasterPassword(nextPwdInput.value);
  if (!check.valid) {
    showCloudError(
      new LocalizedError('WEAK_MASTER_PASSWORD', getMasterPasswordReasonI18nKey(check.reason)),
    );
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
    showCloudError(err);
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
    showCloudError(err);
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
    showCloudError(err);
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
    showCloudError(
      new LocalizedError('CURRENT_PASSWORD_REQUIRED', 'syncUi.cloud.currentPasswordRequired'),
    );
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
