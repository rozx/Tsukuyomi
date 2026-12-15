<script setup lang="ts">
// 书本是坐姿的支撑点，角标独立于角色动作。
import { computed, ref } from 'vue';
import { useI18n } from 'vue-i18n';
import AssistantAvatar from 'src/components/layout/AssistantAvatar.vue';
import type { DeskPetMood } from 'src/composables/desk-pet/desk-pet-state';

const props = defineProps<{
  mood: DeskPetMood;
  runningCount: number;
  /** 待查看小结的结果：成功为勾、有失败为失败数、只有被停止的任务时不显示角标 */
  summaryTone: 'ok' | 'fail' | 'neutral';
  failed: number;
}>();
const emit = defineEmits<{ activate: [] }>();

const { t } = useI18n();

const hovered = ref(false);
const focused = ref(false);
const pose = computed(() => {
  if (props.mood === 'idle') return hovered.value || focused.value ? 'awake' : 'idle';
  if (props.mood === 'running') return 'running';
  return ({ ok: 'success', fail: 'failure', neutral: 'stopped' } as const)[props.summaryTone];
});

const badge = computed(() => {
  if (props.mood === 'running') return { text: String(props.runningCount), tone: 'run' };
  if (props.mood !== 'review' || props.summaryTone === 'neutral') return null;
  if (props.summaryTone === 'fail') return { text: String(props.failed || '!'), tone: 'fail' };
  return { text: '', tone: 'ok' };
});
const label = computed(() => t('deskPetUi.openAssistant'));
</script>

<template>
  <button
    type="button"
    class="dpa"
    :class="'dpa--' + pose"
    @pointerenter="hovered = true"
    @pointerleave="hovered = false"
    @focus="focused = true"
    @blur="focused = false"
    :aria-label="label"
    :title="label"
    data-testid="desk-pet-avatar"
    @click="emit('activate')"
  >
    <AssistantAvatar :key="pose" class="dpa-face" :pose="pose" :size="64" />
    <!-- 数字或结果变化时重新挂载，角标弹一下 -->
    <span
      v-if="badge"
      :key="`${badge.tone}-${badge.text}`"
      class="dpa-badge"
      :class="`dpa-badge--${badge.tone}`"
      aria-hidden="true"
    >
      <i v-if="badge.tone === 'ok'" class="pi pi-check" />
      <template v-else>{{ badge.text }}</template>
    </span>
  </button>
</template>

<style scoped>
.dpa {
  position: relative;
  padding: 0;
  border: none;
  border-radius: 50%;
  background: none;
  cursor: pointer;
  width: clamp(56px, 4.4vw, 64px);
  aspect-ratio: 1;
  outline-offset: 3px;
}
/* 圆形底座只属于能点击的桌宠。立绘和角标在上层，书角和鞋尖可伸到圈外。 */
.dpa::before {
  content: '';
  position: absolute;
  inset: 1px;
  border-radius: inherit;
  border: 1px solid #b4bee27a;
  background:
    radial-gradient(ellipse at 50% 82%, #766fb355, transparent 75%),
    linear-gradient(150deg, #32384bf7, #191c2af7 72%);
  box-shadow:
    inset 0 1px 1px #e6eeff24,
    0 3px 9px #0809164d;
  transition:
    border-color 180ms ease,
    box-shadow 180ms ease;
}
.dpa:hover::before,
.dpa:focus-visible::before {
  border-color: #d1d8fb;
  box-shadow:
    inset 0 0 12px #b4c1ff36,
    0 0 12px #929fff42;
}
.dpa:focus-visible {
  outline: 2px solid #c3d2fc;
}
.dpa:active::before {
  background: #1b1e31;
  box-shadow: inset 0 2px 7px #090c1f99;
}
@media (prefers-reduced-motion: no-preference) {
  .dpa {
    transition: transform 160ms ease;
  }
  .dpa:hover {
    transform: translateY(-2px);
  }
  .dpa:active {
    transform: scale(0.96);
  }
}
.dpa--idle .dpa-face {
  filter: brightness(0.87) saturate(0.82);
}
.dpa-face {
  position: relative;
  transition: filter 180ms ease;
  pointer-events: none;
  filter: drop-shadow(0 2px 3px #09091b60);
}
.dpa-face :deep(img) {
  width: 100%;
  height: auto;
}
.dpa::after {
  content: '';
  position: absolute;
  inset: -3px;
  border-radius: inherit;
  pointer-events: none;
  opacity: 0;
  box-shadow: 0 0 14px 2px #9faef680;
  will-change: opacity;
}
.dpa--running::after {
  animation: writing-glow 4s ease-in-out infinite;
}
.dpa--success .dpa-face {
  animation: cheer 0.8s ease-out;
}
.dpa-badge {
  position: absolute;
  top: 0;
  right: -2px;
  border: 2px solid #181c26;
  z-index: 2;
  min-width: 18px;
  height: 18px;
  padding: 0 3px;
  border-radius: 9px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  font-size: 11px;
  font-weight: 600;
  animation: dpa-pop 360ms cubic-bezier(0.34, 1.56, 0.64, 1);
}

.dpa-badge i {
  font-size: 10px;
}

.dpa-badge--run {
  background: #a3b7cf;
  color: #14171d;
}

.dpa-badge--ok {
  background: #7fc29b;
  color: #14171d;
}

.dpa-badge--fail {
  background: #f0a3a3;
  color: #2a1212;
}

@keyframes writing-glow {
  0%,
  100% {
    opacity: 0;
  }
  45% {
    opacity: 0.85;
  }
}
@keyframes cheer {
  28% {
    transform: translateY(-6px);
  }
  50% {
    transform: translateY(0);
  }
  69% {
    transform: translateY(-2px);
  }
}
@keyframes dpa-pop {
  0% {
    transform: scale(0.3);
  }
  70% {
    transform: scale(1.2);
  }
  100% {
    transform: scale(1);
  }
}

@media (prefers-reduced-motion: reduce) {
  .dpa::before,
  .dpa::after,
  .dpa-face,
  .dpa-badge {
    animation: none;
    transition: none;
  }
}
</style>
