<template>
  <SettingsSection :title="t('settings.background.title')">
    <SettingsToggleRow
      input-id="reading-background-enabled"
      :label="t('settings.background.show')"
      :hint="t('settings.background.hint')"
      :model-value="preferences.enabled"
      @update:model-value="save({ enabled: $event })"
    />
    <template v-if="preferences.enabled">
      <SettingsField :label="t('settings.background.style')">
        <div class="styles" role="group" :aria-label="t('settings.background.style')">
          <button
            v-for="style in styles"
            :key="style.id"
            type="button"
            :data-style="style.id"
            :aria-pressed="preferences.style === style.id"
            @click="save({ style: style.id })"
          >
            <span v-if="variant !== 'mobile'" class="sample">
              <ReadingBackground :preferences="{ ...preferences, style: style.id }" preview />
            </span>
            <span>{{ style.label }}</span>
            <i v-if="preferences.style === style.id" class="pi pi-check" aria-hidden="true" />
          </button>
        </div>
      </SettingsField>
      <div class="sliders">
        <SettingsField
          v-for="slider in sliders"
          :key="slider.key"
          :input-id="'reading-background-' + slider.key"
          :label="slider.label"
          :hint="slider.hint"
        >
          <template #label-aside>{{ preferences[slider.key] }}{{ slider.unit }}</template>
          <input
            :id="'reading-background-' + slider.key"
            type="range"
            :value="preferences[slider.key]"
            :min="slider.min"
            :max="slider.max"
            :step="slider.step"
            :aria-valuetext="preferences[slider.key] + slider.unit"
            @input="draft[slider.key] = ($event.target as HTMLInputElement).valueAsNumber"
            @change="commit(slider.key, $event)"
          />
        </SettingsField>
      </div>
    </template>
  </SettingsSection>
</template>

<script setup lang="ts">
import { computed, reactive } from 'vue';
import { useI18n } from 'vue-i18n';
import type { ReadingBackgroundSettings } from 'src/models/settings';
import { useSettingsStore } from 'src/stores/settings';
import { useDeviceVariant } from 'src/composables/useDeviceVariant';
import { useToastWithHistory } from 'src/composables/useToastHistory';
import ReadingBackground from 'src/components/novel/ReadingBackground.vue';
import SettingsField from './form/SettingsField.vue';
import SettingsSection from './form/SettingsSection.vue';
import SettingsToggleRow from './form/SettingsToggleRow.vue';

const { t } = useI18n();
const { variant } = useDeviceVariant();
const settings = useSettingsStore();
const toast = useToastWithHistory();
const draft = reactive<Partial<ReadingBackgroundSettings>>({});
const preferences = computed(() => ({ ...settings.readingBackground, ...draft }));
const styles = computed(
  () =>
    [
      { id: 'moonlit', label: t('settings.background.moonlit') },
      { id: 'orbit', label: t('settings.background.orbit') },
    ] as const,
);
const sliders = computed(
  () =>
    [
      {
        key: 'speed',
        label: t('settings.background.speed'),
        min: 0.25,
        max: 1.5,
        step: 0.25,
        unit: '×',
        hint: undefined,
      },
      {
        key: 'transparency',
        label: t('settings.background.transparency'),
        min: 0,
        max: 100,
        step: 1,
        unit: '%',
        hint: t('settings.background.transparencyHint'),
      },
    ] as const,
);

async function save(patch: Partial<ReadingBackgroundSettings>) {
  try {
    await settings.setReadingBackground(patch);
  } catch (error) {
    toast.add({
      severity: 'error',
      summary: t('settings.background.saveFailed'),
      detail: String(error),
      life: 5000,
    });
  }
}

// 拖动只更新预览，释放后再走设置存储的串行写入。
async function commit(key: 'speed' | 'transparency', event: Event) {
  const value = (event.target as HTMLInputElement).valueAsNumber;
  await save({ [key]: value });
  if (draft[key] === value) delete draft[key];
}
</script>

<style scoped>
.styles,
.sliders {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 1rem;
}
.styles button {
  position: relative;
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 0.5rem;
  padding: 0 0 0.6rem;
  overflow: hidden;
  border: 1px solid var(--white-opacity-10);
  border-radius: 10px;
  background: var(--white-opacity-2-5);
  font-size: 0.82rem;
  color: var(--moon-50-opacity-85);
  cursor: pointer;
}
.styles button:not(:has(.sample)) {
  padding: 0.6rem 1.75rem;
}
.styles button[aria-pressed='true'],
.styles button:hover {
  border-color: var(--primary-opacity-80);
  background: var(--primary-opacity-10);
}
.styles i {
  position: absolute;
  right: 0.6rem;
  top: 0.6rem;
  color: var(--moon-50-opacity-85);
  font-size: 0.8rem;
}
.sample {
  display: block;
  position: relative;
  width: 100%;
  height: 8rem;
  background: linear-gradient(140deg, #161d2b, #242436);
}
input {
  width: 100%;
  margin: 0.45rem 0;
  accent-color: var(--primary-opacity-100);
  cursor: pointer;
}
@media (max-width: 640px) {
  .sliders {
    grid-template-columns: 1fr;
  }
  .styles {
    gap: 0.5rem;
  }
}
</style>
