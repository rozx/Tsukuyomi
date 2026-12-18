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

    <CloudSyncAuthForm v-if="!cloudStore.isLoggedIn" @registered="generatedRecoveryKey = $event" />

    <!-- 已登录但本地密文库已锁定 -->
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

    <CloudSyncAccountView v-else @logout="handleLogout" />
  </SettingsSection>
</template>

<script setup lang="ts">
import { onMounted, ref } from 'vue';
import Button from 'primevue/button';
import Password from 'primevue/password';
import { useI18n } from 'vue-i18n';
import CloudSyncAccountView from 'src/components/settings/CloudSyncAccountView.vue';
import CloudSyncAuthForm from 'src/components/settings/CloudSyncAuthForm.vue';
import SettingsField from 'src/components/settings/form/SettingsField.vue';
import SettingsNote from 'src/components/settings/form/SettingsNote.vue';
import SettingsSection from 'src/components/settings/form/SettingsSection.vue';
import { useToastWithHistory } from 'src/composables/useToastHistory';
import { useCloudSyncStore } from 'src/stores/cloud-sync';

const { t } = useI18n();
const cloudStore = useCloudSyncStore();
const toast = useToastWithHistory();

const unlockPasswordInput = ref('');
const generatedRecoveryKey = ref<string | null>(null);

onMounted(async () => {
  await cloudStore.initialize();
});

async function handleUnlock() {
  try {
    await cloudStore.unlockLocally(unlockPasswordInput.value);
    unlockPasswordInput.value = '';
    void cloudStore.refreshAccountOverview().catch(() => undefined);
  } catch (err) {
    toast.add({
      severity: 'error',
      summary: t('syncUi.cloud.actionFailed'),
      detail: err instanceof Error ? err.message : String(err),
      life: 5000,
    });
  }
}

async function handleLogout(all: boolean) {
  await cloudStore.logout(all);
  generatedRecoveryKey.value = null;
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
