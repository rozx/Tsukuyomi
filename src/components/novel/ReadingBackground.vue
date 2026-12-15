<template>
  <ReadingSky
    v-if="preferences.enabled && preferences.transparency < 100"
    :preferences="preferences"
    :preview="preview"
    :tablet="tablet"
    :mobile="mobile"
    :workspace="workspace"
    :panel-open="panelOpen"
    :throttled="throttled"
  />
</template>

<script setup lang="ts">
import { defineAsyncComponent } from 'vue';
import type { ReadingBackgroundSettings } from 'src/models/settings';

defineProps<{
  preferences: ReadingBackgroundSettings;
  preview?: boolean;
  tablet?: boolean;
  mobile?: boolean;
  workspace?: boolean;
  panelOpen?: boolean;
  throttled?: boolean;
}>();
const ReadingSky = defineAsyncComponent(() => import('./ReadingSky.vue'));
</script>
