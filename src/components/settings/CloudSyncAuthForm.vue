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

    <SettingsField :label="passwordFieldLabel">
      <Password
        v-model="passwordInput"
        class="w-full"
        input-class="w-full"
        :feedback="authMode !== 'login'"
        toggle-mask
        :placeholder="t('syncUi.cloud.passwordPlaceholder')"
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
import { computed, ref } from 'vue';
import Button from 'primevue/button';
import InputText from 'primevue/inputtext';
import Password from 'primevue/password';
import { useI18n } from 'vue-i18n';
import SettingsField from 'src/components/settings/form/SettingsField.vue';
import SettingsToggleRow from 'src/components/settings/form/SettingsToggleRow.vue';
import { useToastWithHistory } from 'src/composables/useToastHistory';
import { resolveAppLocale } from 'src/models/locale';
import { formatCloudError } from 'src/services/cloud/cloud-error-format';
import { useCloudSyncStore } from 'src/stores/cloud-sync';
import { useSettingsStore } from 'src/stores/settings';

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

async function handleSendOtp() {
  if (!emailInput.value.trim()) return;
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

async function handleSubmit() {
  try {
    if (authMode.value === 'login') {
      await cloudStore.login({
        email: emailInput.value,
        masterPassword: passwordInput.value,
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
    showError(err);
  }
}
</script>
