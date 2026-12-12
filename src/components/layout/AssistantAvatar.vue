<template>
  <picture
    :key="pose"
    class="assistant-avatar"
    :class="{ 'assistant-avatar--glowing': glowing, 'assistant-avatar--portrait': size <= 32 }"
    :style="{ '--avatar-size': size + 'px' }"
  >
    <source v-if="animated" media="(prefers-reduced-motion: reduce)" :srcset="still" />
    <img
      :src="animated ? getAssetUrl('assistant/' + pose + '.svg') : still"
      :alt="t('libraryUi.assistant')"
      :width="size"
      :height="size"
      draggable="false"
    />
  </picture>
</template>

<script setup lang="ts">
import { computed } from 'vue';
import { useI18n } from 'vue-i18n';
import { getAssetUrl } from 'src/utils/assets';

interface Props {
  size?: number;
  glowing?: boolean;
  pose?: 'idle' | 'awake' | 'running' | 'success' | 'failure' | 'stopped';
  animated?: boolean;
}
const props = withDefaults(defineProps<Props>(), { size: 32, pose: 'awake', animated: true });
const { t } = useI18n();
const still = computed(() => getAssetUrl('assistant/' + props.pose + '.webp'));
</script>

<style scoped>
.assistant-avatar {
  display: block;
  flex-shrink: 0;
  line-height: 0;
}
.assistant-avatar img {
  display: block;
  object-fit: contain;
  user-select: none;
}
/* 消息行只取面部近景。大图保留书本、裙摆和双脚。 */
.assistant-avatar--portrait {
  width: var(--avatar-size);
  height: var(--avatar-size);
  overflow: hidden;
  border-radius: 50%;
  background: radial-gradient(#7a73994d, #33384a33);
}
.assistant-avatar--portrait img {
  max-width: none;
  width: 178%;
  height: auto;
  margin-left: -36%;
}
.assistant-avatar--glowing {
  filter: drop-shadow(0 0 9px rgba(180, 140, 255, 0.32));
}
</style>
