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

    <div
      v-if="authMode === 'register'"
      class="flex items-center gap-2 text-xs text-surface-400"
      data-testid="register-step-indicator"
    >
      <span :class="isRegisterEmailStep ? 'font-medium text-primary-400' : 'text-surface-400'">
        {{ t('syncUi.cloud.registerStep1Label') }}
      </span>
      <i class="pi pi-angle-right text-[10px] text-surface-500" aria-hidden="true" />
      <span :class="isRegisterCompleteStep ? 'font-medium text-primary-400' : 'text-surface-500'">
        {{ t('syncUi.cloud.registerStep2Label') }}
      </span>
    </div>

    <SettingsField v-if="!isRegisterCompleteStep" :label="t('syncUi.cloud.emailLabel')">
      <InputText
        v-model="emailInput"
        type="email"
        class="w-full"
        :disabled="sendingOtp || cloudStore.isBusy"
        :placeholder="t('syncUi.cloud.emailPlaceholder')"
      />
    </SettingsField>

    <div
      v-else
      class="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-surface-700/60 bg-surface-900/40 px-3 py-2 text-xs"
      data-testid="register-email-summary"
    >
      <span class="min-w-0 break-all text-surface-300">
        {{
          otpSentEmail === emailInput.trim()
            ? t('syncUi.cloud.registerOtpSentTarget', { email: emailInput.trim() })
            : t('syncUi.cloud.registerTargetEmail', { email: emailInput.trim() })
        }}
      </span>
      <Button
        size="small"
        text
        severity="secondary"
        icon="pi pi-arrow-left"
        :disabled="cloudStore.isBusy"
        :label="t('syncUi.cloud.registerBackToEmailBtn')"
        @click="handleBackToEmailStep"
      />
    </div>

    <SettingsField v-if="isRegisterCompleteStep" :label="t('syncUi.cloud.otpLabel')">
      <InputText
        v-model="otpInput"
        class="w-full"
        :placeholder="t('syncUi.cloud.otpPlaceholder')"
      />
    </SettingsField>

    <SettingsField v-if="authMode === 'recovery'" :label="t('syncUi.cloud.recoveryKeyLabel')">
      <InputText
        v-model="recoveryKeyInput"
        class="w-full font-mono"
        :placeholder="t('syncUi.cloud.recoveryKeyPlaceholder')"
      />
    </SettingsField>

    <SettingsField
      v-if="!isRegisterEmailStep"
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
        :key="activeTurnstileAction"
        ref="turnstileRef"
        :site-key="turnstileSiteKey"
        :action="activeTurnstileAction"
        :api-endpoint="DEFAULT_CLOUD_API_ENDPOINT"
        @token="turnstileToken = $event"
        @expired="turnstileToken = ''"
        @error="turnstileToken = ''"
      />
    </SettingsField>

    <SettingsToggleRow
      v-if="!isRegisterEmailStep"
      v-model="rememberDevice"
      input-id="cloud-auth-remember-device"
      :label="t('syncUi.cloud.rememberDeviceLabel')"
      :hint="t('syncUi.cloud.rememberDeviceHint')"
      :disabled="cloudStore.isBusy"
    />

    <div v-if="isRegisterEmailStep" class="flex flex-wrap items-center gap-2">
      <Button
        icon="pi pi-envelope"
        :loading="sendingOtp"
        :label="t('syncUi.cloud.sendOtp')"
        @click="handleSendOtp"
      />
      <Button
        size="small"
        text
        severity="secondary"
        :disabled="sendingOtp || !emailInput.trim()"
        :label="t('syncUi.cloud.registerHasOtpBtn')"
        @click="handleProceedWithExistingOtp"
      />
    </div>

    <div v-else class="flex flex-wrap gap-2">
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
const registerStep = ref<'verify-email' | 'complete-register'>('verify-email');
const otpSentEmail = ref('');
const emailInput = ref('');
const otpInput = ref('');
const passwordInput = ref('');
const recoveryKeyInput = ref('');
const rememberDevice = ref(true);
const sendingOtp = ref(false);

interface TurnstileWidgetHandle {
  reset: () => void;
}

const turnstileToken = ref('');
const turnstileRef = ref<TurnstileWidgetHandle | null>(null);
let sendOtpGeneration = 0;

watch(authMode, () => {
  sendOtpGeneration += 1;
  turnstileToken.value = '';
  registerStep.value = 'verify-email';
  otpSentEmail.value = '';
});

watch(registerStep, () => {
  turnstileToken.value = '';
});

onMounted(() => {
  void cloudStore.fetchServerStatus();
});

const showTurnstile = computed(
  () => cloudStore.turnstileConfig.enabled && Boolean(cloudStore.turnstileConfig.siteKey),
);
const turnstileSiteKey = computed(() => cloudStore.turnstileConfig.siteKey ?? '');

const isRegisterEmailStep = computed(
  () => authMode.value === 'register' && registerStep.value === 'verify-email',
);
const isRegisterCompleteStep = computed(
  () => authMode.value === 'register' && registerStep.value === 'complete-register',
);

const activeTurnstileAction = computed<CloudTurnstileAction>(() => {
  if (authMode.value === 'register') {
    return registerStep.value === 'verify-email' ? 'otp_send' : 'register';
  }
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

function isSameOtpSendTarget(requestGen: number, expectedEmail: string): boolean {
  return (
    requestGen === sendOtpGeneration &&
    authMode.value === 'register' &&
    registerStep.value === 'verify-email' &&
    emailInput.value.trim() === expectedEmail
  );
}

function handleProceedWithExistingOtp(): void {
  if (sendingOtp.value || !emailInput.value.trim()) return;
  turnstileToken.value = '';
  registerStep.value = 'complete-register';
}

function handleBackToEmailStep(): void {
  turnstileToken.value = '';
  registerStep.value = 'verify-email';
}

async function handleSendOtp() {
  if (sendingOtp.value) return;
  const trimmedEmail = emailInput.value.trim();
  if (!trimmedEmail) return;
  const requestGen = sendOtpGeneration;
  sendingOtp.value = true;
  let sentRequest = false;
  let advancedToStep2 = false;
  try {
    const requiresTurnstile = await ensureTurnstileStatusLoaded();
    if (!isSameOtpSendTarget(requestGen, trimmedEmail)) return;
    if (requiresTurnstile && !turnstileToken.value) {
      showError(new LocalizedError('TURNSTILE_REQUIRED_LOCAL', 'syncUi.cloud.turnstileRequired'));
      return;
    }
    const token = turnstileToken.value || undefined;
    sentRequest = true;
    await cloudStore.sendOtp(trimmedEmail, 'register', settingsStore.uiLocale, token);
    if (isSameOtpSendTarget(requestGen, trimmedEmail)) {
      toast.add({
        severity: 'success',
        summary: t('syncUi.cloud.actionSucceeded'),
        detail: t('syncUi.cloud.otpSent'),
        life: 3000,
      });
      otpSentEmail.value = trimmedEmail;
      otpInput.value = '';
      turnstileToken.value = '';
      registerStep.value = 'complete-register';
      advancedToStep2 = true;
    }
  } catch (err) {
    handleTurnstileErrorRecovery(err);
    showError(err);
  } finally {
    sendingOtp.value = false;
    if (
      sentRequest &&
      !advancedToStep2 &&
      requestGen === sendOtpGeneration &&
      authMode.value === 'register' &&
      registerStep.value === 'verify-email'
    ) {
      turnstileToken.value = '';
      turnstileRef.value?.reset();
    }
  }
}

async function handleSubmit() {
  if (isRegisterEmailStep.value) return;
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
  if (requiresTurnstile && !turnstileToken.value) {
    showError(new LocalizedError('TURNSTILE_REQUIRED_LOCAL', 'syncUi.cloud.turnstileRequired'));
    return;
  }
  const token = turnstileToken.value || undefined;
  const submittedMode = authMode.value;
  const submittedStep = registerStep.value;
  try {
    if (submittedMode === 'login') {
      await cloudStore.login({
        email: emailInput.value.trim(),
        masterPassword: passwordInput.value,
        ...(token ? { turnstileToken: token } : {}),
        rememberDeviceUnlock: rememberDevice.value,
      });
      passwordInput.value = '';
      void cloudStore.refreshAccountOverview().catch(() => undefined);
      return;
    }

    if (submittedMode === 'register') {
      await cloudStore.register({
        email: emailInput.value.trim(),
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
      email: emailInput.value.trim(),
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
    if (
      authMode.value === submittedMode &&
      (submittedMode !== 'register' || registerStep.value === submittedStep)
    ) {
      turnstileToken.value = '';
      turnstileRef.value?.reset();
    }
  }
}
</script>
