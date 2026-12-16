<script setup lang="ts">
import { computed } from 'vue';
import type { ChapterStatus } from 'src/utils/chapter-status';

const props = withDefaults(
  defineProps<{
    status: ChapterStatus;
    percent?: number | null;
  }>(),
  { percent: null },
);

const RADIUS = 5.6;
const CIRCUMFERENCE = 2 * Math.PI * RADIUS;

const clampedPercent = computed(() => {
  const raw = props.percent ?? 0;
  return Math.max(0, Math.min(100, raw));
});

const dashOffset = computed(() => CIRCUMFERENCE * (1 - clampedPercent.value / 100));
</script>

<template>
  <svg
    class="cpr-ring"
    :class="`cpr-ring--${status}`"
    width="14"
    height="14"
    viewBox="0 0 16 16"
    aria-hidden="true"
  >
    <template v-if="status === 'done'">
      <circle
        cx="8"
        cy="8"
        r="6.2"
        fill="rgba(167, 209, 176, 0.14)"
        stroke="#A7D1B0"
        stroke-width="1.3"
      />
      <path
        d="M5.2 8.2L7.1 10.1L10.8 6.1"
        fill="none"
        stroke="#A7D1B0"
        stroke-width="1.45"
        stroke-linecap="round"
        stroke-linejoin="round"
      />
    </template>
    <g v-else-if="status === 'inProgress'" transform="rotate(-90 8 8)">
      <circle
        cx="8"
        cy="8"
        :r="RADIUS"
        fill="none"
        stroke="rgba(163, 183, 207, 0.22)"
        stroke-width="1.6"
      />
      <circle
        cx="8"
        cy="8"
        :r="RADIUS"
        fill="none"
        stroke="#A3B7CF"
        stroke-width="1.6"
        :stroke-dasharray="CIRCUMFERENCE.toFixed(2)"
        :stroke-dashoffset="dashOffset.toFixed(2)"
        stroke-linecap="round"
      />
    </g>
    <circle
      v-else
      cx="8"
      cy="8"
      r="5.5"
      fill="none"
      stroke="rgba(174, 183, 198, 0.38)"
      stroke-width="1.2"
      stroke-dasharray="2 2"
    />
  </svg>
</template>

<style scoped>
.cpr-ring {
  display: block;
  width: 14px;
  height: 14px;
  flex-shrink: 0;
}
</style>
