<template>
  <div class="space-y-4">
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
      <div class="space-y-2">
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
        <div v-if="showTurnstile && turnstileSiteKey" class="pt-1">
          <div class="mb-1 text-xs text-surface-400">
            {{ t('syncUi.cloud.turnstileOtpLabel') }}
          </div>
          <CloudTurnstileWidget
            ref="otpTurnstileRef"
            :site-key="turnstileSiteKey"
            action="otp_send"
            :api-endpoint="DEFAULT_CLOUD_API_ENDPOINT"
            @token="otpTurnstileToken = $event"
            @expired="otpTurnstileToken = ''"
            @error="otpTurnstileToken = ''"
          />
        </div>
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
      :label="passwordFieldLabel"
      :hint="authMode !== 'login' ? t('syncUi.cloud.passwordRuleHint') : undefined"
    >
      <Password
        v-model="passwordInput"
        class="w-full"
        input-class="w-full"
        :feedback="authMode !== 'login'"
        toggle-mask
        :placeholder="t('syncUi.cloud.passwordPlaceholder')"
      />
      <p v-if="passwordValidationError" class="mt-1 text-xs text-amber-400">
        {{ passwordValidationError }}
      </p>
    </SettingsField>

    <SettingsField
      v-if="showTurnstile && turnstileSiteKey"
      :label="t('syncUi.cloud.turnstileLabel')"
    >
      <CloudTurnstileWidget
        ref="submitTurnstileRef"
        :site-key="turnstileSiteKey"
        :action="submitTurnstileAction"
        :api-endpoint="DEFAULT_CLOUD_API_ENDPOINT"
        @token="submitTurnstileToken = $event"
        @expired="submitTurnstileToken = ''"
        @error="submitTurnstileToken = ''"
      />
    </SettingsField>

    <SettingsToggleRow
      v-model="rememberDevice"
      input-id="cloud-auth-remember-device"
      :label="t('syncUi.cloud.rememberDeviceLabel')"
      :hint="t('syncUi.cloud.rememberDeviceHint')"
      :disabled="cloudStore.isBusy"
    />

    <div class="flex flex-wrap gap-2">
      <Button
        :icon="submitIcon"
        :loading="cloudStore.isBusy"
        :label="submitLabel"
        @click="handleSubmit"
      />
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue';
import Button from 'primevue/button';
import InputText from 'primevue/inputtext';
import Password from 'primevue/password';
import { useI18n } from 'vue-i18n';
import CloudTurnstileWidget from 'src/components/settings/CloudTurnstileWidget.vue';
import SettingsField from 'src/components/settings/form/SettingsField.vue';
import SettingsToggleRow from 'src/components/settings/form/SettingsToggleRow.vue';
import { useToastWithHistory } from 'src/composables/useToastHistory';
import { DEFAULT_CLOUD_API_ENDPOINT, type CloudTurnstileAction } from 'src/models/cloud-sync';
import { resolveAppLocale } from 'src/models/locale';
import { CloudApiError } from 'src/services/cloud/cloud-api-client';
import { formatCloudError } from 'src/services/cloud/cloud-error-format';
import {
  getMasterPasswordReasonI18nKey,
  validateMasterPassword,
} from 'src/services/cloud/cloud-password';
import { useCloudSyncStore } from 'src/stores/cloud-sync';
import { useSettingsStore } from 'src/stores/settings';
import { LocalizedError } from 'src/utils/localized-error';

const { t, locale } = useI18n();
const cloudStore = useCloudSyncStore();
const settingsStore = useSettingsStore();
const toast = useToastWithHistory();

const authMode = ref<'login' | 'register' | 'recovery'>('login');
const emailInput = ref('');
const otpInput = ref('');
const passwordInput = ref('');
const recoveryKeyInput = ref('');
const rememberDevice = ref(true);
const sendingOtp = ref(false);

interface TurnstileWidgetHandle {
  reset: () => void;
}

const otpTurnstileToken = ref('');
const submitTurnstileToken = ref('');
const otpTurnstileRef = ref<TurnstileWidgetHandle | null>(null);
const submitTurnstileRef = ref<TurnstileWidgetHandle | null>(null);

watch(authMode, () => {
  otpTurnstileToken.value = '';
  submitTurnstileToken.value = '';
});

onMounted(() => {
  void cloudStore.fetchServerStatus();
});

const showTurnstile = computed(
  () => cloudStore.turnstileConfig.enabled && Boolean(cloudStore.turnstileConfig.siteKey),
);
const turnstileSiteKey = computed(() => cloudStore.turnstileConfig.siteKey ?? '');

const submitTurnstileAction = computed<CloudTurnstileAction>(() => {
  if (authMode.value === 'register') return 'register';
  if (authMode.value === 'recovery') return 'recovery_verify';
  return 'login';
});

const passwordValidationError = computed(() => {
  if (authMode.value === 'login' || !passwordInput.value) return '';
  const check = validateMasterPassword(passwordInput.value);
  return check.valid ? '' : t(getMasterPasswordReasonI18nKey(check.reason));
});

const passwordFieldLabel = computed(() =>
  authMode.value === 'recovery'
    ? t('syncUi.cloud.newPasswordLabel')
    : t('syncUi.cloud.passwordLabel'),
);

const submitIcon = computed(() => {
  if (authMode.value === 'register') return 'pi pi-user-plus';
  if (authMode.value === 'recovery') return 'pi pi-key';
  return 'pi pi-sign-in';
});

const submitLabel = computed(() => {
  if (authMode.value === 'register') return t('syncUi.cloud.registerBtn');
  if (authMode.value === 'recovery') return t('syncUi.cloud.recoverBtn');
  return t('syncUi.cloud.loginBtn');
});

function showError(err: unknown) {
  console.error('[cloud-sync] auth action failed:', err);
  toast.add({
    severity: 'error',
    summary: t('syncUi.cloud.actionFailed'),
    detail: formatCloudError(err, resolveAppLocale(locale.value), 'auth'),
    life: 5000,
  });
}

async function ensureTurnstileStatusLoaded(): Promise<boolean> {
  if (!cloudStore.turnstileStatusLoaded) {
    await cloudStore.fetchServerStatus();
  }
  return showTurnstile.value;
}

function handleTurnstileErrorRecovery(err: unknown): void {
  if (err instanceof CloudApiError && err.code === 'TURNSTILE_REQUIRED') {
    void cloudStore.fetchServerStatus(true);
  }
}

async function handleSendOtp() {
  if (!emailInput.value.trim()) return;
  const requiresTurnstile = await ensureTurnstileStatusLoaded();
  if (requiresTurnstile && !otpTurnstileToken.value) {
    showError(new LocalizedError('TURNSTILE_REQUIRED_LOCAL', 'syncUi.cloud.turnstileRequired'));
    return;
  }
  const token = otpTurnstileToken.value || undefined;
  sendingOtp.value = true;
  try {
    await cloudStore.sendOtp(emailInput.value, 'register', settingsStore.uiLocale, token);
    toast.add({
      severity: 'success',
      summary: t('syncUi.cloud.actionSucceeded'),
      detail: t('syncUi.cloud.otpSent'),
      life: 3000,
    });
  } catch (err) {
    handleTurnstileErrorRecovery(err);
    showError(err);
  } finally {
    sendingOtp.value = false;
    otpTurnstileToken.value = '';
    otpTurnstileRef.value?.reset();
  }
}

async function handleSubmit() {
  if (authMode.value !== 'login') {
    const check = validateMasterPassword(passwordInput.value);
    if (!check.valid) {
      showError(
        new LocalizedError('WEAK_MASTER_PASSWORD', getMasterPasswordReasonI18nKey(check.reason)),
      );
      return;
    }
  }
  const requiresTurnstile = await ensureTurnstileStatusLoaded();
  if (requiresTurnstile && !submitTurnstileToken.value) {
    showError(new LocalizedError('TURNSTILE_REQUIRED_LOCAL', 'syncUi.cloud.turnstileRequired'));
    return;
  }
  const token = submitTurnstileToken.value || undefined;
  try {
    if (authMode.value === 'login') {
      await cloudStore.login({
        email: emailInput.value,
        masterPassword: passwordInput.value,
        ...(token ? { turnstileToken: token } : {}),
        rememberDeviceUnlock: rememberDevice.value,
      });
      passwordInput.value = '';
      void cloudStore.refreshAccountOverview().catch(() => undefined);
      return;
    }

    if (authMode.value === 'register') {
      await cloudStore.register({
        email: emailInput.value,
        otpCode: otpInput.value,
        masterPassword: passwordInput.value,
        ...(token ? { turnstileToken: token } : {}),
        rememberDeviceUnlock: rememberDevice.value,
      });
      passwordInput.value = '';
      otpInput.value = '';
      return;
    }

    await cloudStore.recoverWithRecoveryKey({
      email: emailInput.value,
      recoveryKey: recoveryKeyInput.value,
      newMasterPassword: passwordInput.value,
      ...(token ? { turnstileToken: token } : {}),
      rememberDeviceUnlock: rememberDevice.value,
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
    handleTurnstileErrorRecovery(err);
    showError(err);
  } finally {
    submitTurnstileToken.value = '';
    submitTurnstileRef.value?.reset();
  }
}
</script>
