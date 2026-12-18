<template>
  <SettingsSection :title="t('syncUi.cloud.title')">
    <template #description>
      {{ t('syncUi.cloud.description') }}
    </template>

    <!-- 一次性 Recovery Key 展示横幅 -->
    <div
      v-if="generatedRecoveryKey"
      class="rounded-lg border border-amber-500/40 bg-amber-500/10 p-4 space-y-2"
    >
      <div class="font-medium text-amber-300">
        {{ t('syncUi.cloud.recoveryBannerTitle') }}
      </div>
      <p class="text-xs text-surface-300">
        {{ t('syncUi.cloud.recoveryBannerDesc') }}
      </p>
      <code class="block select-all break-all rounded bg-surface-950/70 p-2 font-mono text-xs">
        {{ generatedRecoveryKey }}
      </code>
      <div class="flex flex-wrap gap-2 pt-1">
        <Button
          size="small"
          severity="secondary"
          icon="pi pi-copy"
          :label="t('syncUi.cloud.copyRecoveryKey')"
          @click="copyRecoveryKey"
        />
        <Button
          size="small"
          severity="warn"
          icon="pi pi-check"
          :label="t('syncUi.cloud.dismissRecoveryKey')"
          @click="generatedRecoveryKey = null"
        />
      </div>
    </div>

    <!-- 状态 1：未登录 -->
    <div v-if="!cloudStore.isLoggedIn" class="space-y-4">
      <SettingsField
        :label="t('syncUi.cloud.endpointLabel')"
        :hint="t('syncUi.cloud.endpointHint')"
      >
        <InputText v-model="endpointInput" class="w-full" @blur="applyEndpoint" />
      </SettingsField>

      <div class="flex flex-wrap gap-2">
        <Button
          size="small"
          :severity="authMode === 'login' ? 'primary' : 'secondary'"
          :label="t('syncUi.cloud.modeLogin')"
          @click="authMode = 'login'"
        />
        <Button
          size="small"
          :severity="authMode === 'register' ? 'primary' : 'secondary'"
          :label="t('syncUi.cloud.modeRegister')"
          @click="authMode = 'register'"
        />
        <Button
          size="small"
          :severity="authMode === 'recovery' ? 'primary' : 'secondary'"
          :label="t('syncUi.cloud.modeRecovery')"
          @click="authMode = 'recovery'"
        />
      </div>

      <SettingsField :label="t('syncUi.cloud.emailLabel')">
        <InputText
          v-model="emailInput"
          type="email"
          class="w-full"
          :placeholder="t('syncUi.cloud.emailPlaceholder')"
        />
      </SettingsField>

      <SettingsField v-if="authMode === 'register'" :label="t('syncUi.cloud.otpLabel')">
        <div class="flex gap-2">
          <InputText
            v-model="otpInput"
            class="flex-1"
            :placeholder="t('syncUi.cloud.otpPlaceholder')"
          />
          <Button
            severity="secondary"
            :loading="sendingOtp"
            :label="t('syncUi.cloud.sendOtp')"
            @click="handleSendOtp"
          />
        </div>
      </SettingsField>

      <SettingsField v-if="authMode === 'recovery'" :label="t('syncUi.cloud.recoveryKeyLabel')">
        <InputText
          v-model="recoveryKeyInput"
          class="w-full font-mono"
          :placeholder="t('syncUi.cloud.recoveryKeyPlaceholder')"
        />
      </SettingsField>

      <SettingsField
        :label="
          authMode === 'recovery'
            ? t('syncUi.cloud.newPasswordLabel')
            : t('syncUi.cloud.passwordLabel')
        "
      >
        <Password
          v-model="passwordInput"
          class="w-full"
          input-class="w-full"
          :feedback="authMode !== 'login'"
          toggle-mask
          :placeholder="t('syncUi.cloud.passwordPlaceholder')"
        />
      </SettingsField>

      <div class="flex flex-wrap gap-2">
        <Button
          v-if="authMode === 'login'"
          icon="pi pi-sign-in"
          :loading="cloudStore.isBusy"
          :label="t('syncUi.cloud.loginBtn')"
          @click="handleLogin"
        />
        <Button
          v-else-if="authMode === 'register'"
          icon="pi pi-user-plus"
          :loading="cloudStore.isBusy"
          :label="t('syncUi.cloud.registerBtn')"
          @click="handleRegister"
        />
        <Button
          v-else
          icon="pi pi-key"
          :loading="cloudStore.isBusy"
          :label="t('syncUi.cloud.recoverBtn')"
          @click="handleRecover"
        />
      </div>
    </div>

    <!-- 状态 2：已登录但本地密文库已锁定 -->
    <div v-else-if="!cloudStore.isUnlocked" class="space-y-4">
      <SettingsNote>
        {{ t('syncUi.cloud.lockedNotice', { email: cloudStore.account?.email ?? '' }) }}
      </SettingsNote>
      <SettingsField :label="t('syncUi.cloud.passwordLabel')">
        <Password
          v-model="unlockPasswordInput"
          class="w-full"
          input-class="w-full"
          :feedback="false"
          toggle-mask
          @keyup.enter="handleUnlock"
        />
      </SettingsField>
      <div class="flex flex-wrap gap-2">
        <Button
          icon="pi pi-lock-open"
          :loading="cloudStore.isBusy"
          :label="t('syncUi.cloud.unlockBtn')"
          @click="handleUnlock"
        />
        <Button
          severity="secondary"
          icon="pi pi-sign-out"
          :label="t('syncUi.cloud.logoutBtn')"
          @click="handleLogout(false)"
        />
      </div>
    </div>

    <!-- 状态 3：已解锁，显示配额、5 GB 熔断提示、同步操作与会话管理 -->
    <div v-else class="space-y-4">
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
          <span>
            {{
              t('syncUi.cloud.storageSummary', {
                used: formatBytes(cloudStore.account?.storageUsedBytes ?? 0),
                quota: formatBytes(cloudStore.account?.quotaBytes ?? 0),
                percent: cloudStore.storageUsagePercent,
              })
            }}
          </span>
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
          @click="handleLogout(false)"
        />
        <Button
          severity="danger"
          outlined
          icon="pi pi-power-off"
          :label="t('syncUi.cloud.logoutAllBtn')"
          @click="handleLogout(true)"
        />
      </div>

      <!-- 修改主密码展开区 -->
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

      <!-- 活跃设备会话 -->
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
  </SettingsSection>
</template>

<script setup lang="ts">
import { computed, onMounted, ref } from 'vue';
import Button from 'primevue/button';
import InputText from 'primevue/inputtext';
import Password from 'primevue/password';
import ProgressBar from 'primevue/progressbar';
import { useI18n } from 'vue-i18n';
import SettingsField from 'src/components/settings/form/SettingsField.vue';
import SettingsNote from 'src/components/settings/form/SettingsNote.vue';
import SettingsSection from 'src/components/settings/form/SettingsSection.vue';
import { useToastWithHistory } from 'src/composables/useToastHistory';
import { useCloudSyncStore } from 'src/stores/cloud-sync';
import { useSettingsStore } from 'src/stores/settings';

const { t, locale } = useI18n();
const cloudStore = useCloudSyncStore();
const settingsStore = useSettingsStore();
const toast = useToastWithHistory();

const authMode = ref<'login' | 'register' | 'recovery'>('login');
const endpointInput = ref(cloudStore.apiEndpoint);
const emailInput = ref('');
const otpInput = ref('');
const passwordInput = ref('');
const recoveryKeyInput = ref('');
const unlockPasswordInput = ref('');
const generatedRecoveryKey = ref<string | null>(null);
const sendingOtp = ref(false);

const showChangePassword = ref(false);
const currentPwdInput = ref('');
const nextPwdInput = ref('');

onMounted(async () => {
  await cloudStore.initialize();
  endpointInput.value = cloudStore.apiEndpoint;
});

const lastSyncText = computed(() => {
  const acc = cloudStore.account;
  if (!acc || !acc.lastSyncTime) return t('syncUi.cloud.neverSynced');
  return t('syncUi.cloud.lastSyncLabel', {
    time: new Date(acc.lastSyncTime).toLocaleString(locale.value),
    seq: acc.lastSyncedSeq,
  });
});

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function applyEndpoint() {
  cloudStore.setApiEndpoint(endpointInput.value);
}

function showError(err: unknown) {
  toast.add({
    severity: 'error',
    summary: t('syncUi.cloud.actionFailed'),
    detail: err instanceof Error ? err.message : String(err),
    life: 5000,
  });
}

async function handleSendOtp() {
  if (!emailInput.value.trim()) return;
  applyEndpoint();
  sendingOtp.value = true;
  try {
    await cloudStore.sendOtp(emailInput.value, 'register', settingsStore.uiLocale);
    toast.add({
      severity: 'success',
      summary: t('syncUi.cloud.actionSucceeded'),
      detail: t('syncUi.cloud.otpSent'),
      life: 3000,
    });
  } catch (err) {
    showError(err);
  } finally {
    sendingOtp.value = false;
  }
}

async function handleLogin() {
  applyEndpoint();
  try {
    await cloudStore.login({
      email: emailInput.value,
      masterPassword: passwordInput.value,
    });
    passwordInput.value = '';
    void cloudStore.refreshAccountOverview().catch(() => undefined);
  } catch (err) {
    showError(err);
  }
}

async function handleRegister() {
  applyEndpoint();
  try {
    const { recoveryKey } = await cloudStore.register({
      email: emailInput.value,
      otpCode: otpInput.value,
      masterPassword: passwordInput.value,
    });
    generatedRecoveryKey.value = recoveryKey;
    passwordInput.value = '';
    otpInput.value = '';
  } catch (err) {
    showError(err);
  }
}

async function handleRecover() {
  applyEndpoint();
  try {
    await cloudStore.recoverWithRecoveryKey({
      email: emailInput.value,
      recoveryKey: recoveryKeyInput.value,
      newMasterPassword: passwordInput.value,
    });
    passwordInput.value = '';
    recoveryKeyInput.value = '';
    toast.add({
      severity: 'success',
      summary: t('syncUi.cloud.actionSucceeded'),
      detail: t('syncUi.cloud.recoveredSuccess'),
      life: 4000,
    });
  } catch (err) {
    showError(err);
  }
}

async function handleUnlock() {
  try {
    await cloudStore.unlockLocally(unlockPasswordInput.value);
    unlockPasswordInput.value = '';
    void cloudStore.refreshAccountOverview().catch(() => undefined);
  } catch (err) {
    showError(err);
  }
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

async function handleLogout(all: boolean) {
  await cloudStore.logout(all);
  generatedRecoveryKey.value = null;
}

async function handleRevokeSession(sessionId: string) {
  try {
    await cloudStore.revokeSession(sessionId);
  } catch (err) {
    showError(err);
  }
}

async function copyRecoveryKey() {
  if (!generatedRecoveryKey.value || typeof navigator === 'undefined' || !navigator.clipboard) {
    return;
  }
  await navigator.clipboard.writeText(generatedRecoveryKey.value);
  toast.add({
    severity: 'success',
    summary: t('syncUi.cloud.actionSucceeded'),
    detail: t('syncUi.cloud.copied'),
    life: 2500,
  });
}
</script>
