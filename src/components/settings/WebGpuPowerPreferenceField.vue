<template>
  <SettingsField
    data-testid="webgpu-power-preference-field"
    :label="t('settingsUi.embedding.powerPreference')"
    :hint="t('settingsUi.embedding.powerPreferenceHint')"
    hint-id="webgpu-power-preference-hint"
  >
    <div
      class="power-preference-group"
      role="group"
      :aria-label="t('settingsUi.embedding.powerPreference')"
      aria-describedby="webgpu-power-preference-hint"
    >
      <button
        v-for="option in options"
        :key="option.value"
        type="button"
        class="power-preference-option"
        :data-power="option.value"
        :aria-pressed="powerPreference === option.value"
        @click="select(option.value)"
      >
        <span>{{ option.label }}</span>
        <i v-if="powerPreference === option.value" class="pi pi-check" aria-hidden="true" />
      </button>
    </div>
  </SettingsField>
</template>

<script setup lang="ts">
import { computed, onUnmounted, ref } from 'vue';
import { useI18n } from 'vue-i18n';
import type { WebGpuPowerPreference } from 'src/models/embedding';
import { EmbeddingService } from 'src/services/embedding-service';
import { LocalReranker } from 'src/services/local-reranker';
import {
  getWebGpuPowerPreference,
  setWebGpuPowerPreference,
  subscribeWebGpuPowerPreference,
} from 'src/utils/webgpu-power-preference';
import SettingsField from './form/SettingsField.vue';

const { t } = useI18n();
const powerPreference = ref<WebGpuPowerPreference>(getWebGpuPowerPreference());
const options = computed(() => [
  { label: t('settingsUi.embedding.powerLow'), value: 'low-power' as const },
  { label: t('settingsUi.embedding.powerHigh'), value: 'high-performance' as const },
]);

const unsubscribe = subscribeWebGpuPowerPreference((pref) => {
  powerPreference.value = pref;
});
onUnmounted(() => unsubscribe());

const select = (value: WebGpuPowerPreference) => {
  if (value === powerPreference.value) return;
  powerPreference.value = value;
  setWebGpuPowerPreference(value);
  void EmbeddingService.applyPowerPreference();
  LocalReranker.applyPowerPreference();
};
</script>

<style scoped>
.power-preference-group {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 0.6rem;
}

.power-preference-option {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 0.5rem;
  padding: 0.6rem 0.8rem;
  border: 1px solid var(--white-opacity-10);
  border-radius: 10px;
  background: var(--white-opacity-2-5);
  font-size: 0.82rem;
  color: var(--moon-50-opacity-85);
  text-align: left;
  cursor: pointer;
  transition:
    border-color 150ms ease,
    background-color 150ms ease;
}

.power-preference-option[aria-pressed='true'],
.power-preference-option:hover {
  border-color: var(--primary-opacity-80);
  background: var(--primary-opacity-10);
}

.power-preference-option:focus-visible {
  outline: 2px solid var(--primary-opacity-80);
  outline-offset: 2px;
}

.power-preference-option i {
  flex-shrink: 0;
  font-size: 0.78rem;
  color: var(--moon-50-opacity-85);
}

@media (max-width: 640px) {
  .power-preference-group {
    grid-template-columns: 1fr;
  }
}

@media (prefers-reduced-motion: reduce) {
  .power-preference-option {
    transition: none;
  }
}
</style>
