<script setup lang="ts">
/**
 * 同步状态面板的「下次同步时间」区块。从 SyncStatusBody 拆出，
 * 把 v-if/v-else-if/v-else 四分支链搬进子组件，降低父模板圈复杂度。
 */
import { computed } from 'vue';
import { formatClockTime } from 'src/utils/format';
import { useSettingsStore } from 'src/stores/settings';
import { useI18n } from 'vue-i18n';

const { t } = useI18n();

interface Props {
  enabled: boolean;
  nextSyncTime: number | null | undefined;
  nowMs: number;
}

const props = defineProps<Props>();
const settingsStore = useSettingsStore();

const formatNextSyncTime = computed(() => {
  const next = props.nextSyncTime;
  if (!next) return t('syncUi.panel.notScheduled');
  const diff = next - props.nowMs;
  if (diff <= 0) return t('syncUi.panel.soon');
  const minutes = Math.floor(diff / 60000);
  const hours = Math.floor(minutes / 60);
  if (hours > 0) return t('syncUi.panel.inHours', { count: hours });
  if (minutes > 0) return t('syncUi.panel.inMinutes', { count: minutes });
  return t('syncUi.panel.soon');
});

/**
 * 计划时刻的绝对时钟展示（仅在计划时间晚于当前时间时展示）：
 * 同日显示时:分（如 21:40），跨日附带月日；避免把未来时间戳传入面向过去时间的 `formatRelativeTime`。
 */
const scheduledTimeLabel = computed<string | null>(() => {
  const next = props.nextSyncTime;
  if (!props.enabled || !next || next <= props.nowMs) return null;
  const target = new Date(next);
  const now = new Date(props.nowMs);
  const sameDay =
    target.getFullYear() === now.getFullYear() &&
    target.getMonth() === now.getMonth() &&
    target.getDate() === now.getDate();
  if (sameDay) {
    return formatClockTime(next, settingsStore.uiLocale);
  }
  return target.toLocaleDateString(settingsStore.uiLocale, {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
});
</script>

<template>
  <div>
    <label class="text-xs text-moon/60">{{ t('syncUi.panel.next') }}</label>
    <p v-if="enabled && nextSyncTime" class="text-sm text-moon/90 mt-1">
      {{ formatNextSyncTime }}
    </p>
    <p v-else-if="enabled" class="text-sm text-moon/70 mt-1">{{ t('syncUi.panel.autoOff') }}</p>
    <p v-else class="text-sm text-moon/70 mt-1">{{ t('syncUi.panel.off') }}</p>
    <p v-if="scheduledTimeLabel" class="text-xs text-moon/50 mt-1">
      {{ scheduledTimeLabel }}
    </p>
  </div>
</template>
