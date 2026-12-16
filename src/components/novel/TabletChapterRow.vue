<script setup lang="ts">
import { computed } from 'vue';
import { useI18n } from 'vue-i18n';
import type { Chapter, Novel } from 'src/models/novel';
import type { ChapterStatus } from 'src/utils/chapter-status';
import { getChapterDisplayTitle } from 'src/utils';
import ChapterProgressRing from 'src/components/novel/ChapterProgressRing.vue';
import ChapterBatchCheck from 'src/components/novel/chapter-batch/ChapterBatchCheck.vue';
import ChapterBatchBadge from 'src/components/novel/chapter-batch/ChapterBatchBadge.vue';

const { t } = useI18n();

const props = defineProps<{
  chapter: Chapter;
  isSelected: boolean;
  isLoading?: boolean;
  book: Novel | null;
  status: ChapterStatus;
  percent: number | null;
  statusLabel: string;
  statusTextColor: string;
  /** 管理模式：显示行尾 ⋮ 操作按钮，点击章节行不跳转 */
  managing?: boolean;
  /** 多选模式：复选框 + 状态徽章，隐藏 ⋮ */
  selecting?: boolean;
  checked?: boolean;
}>();

const emit = defineEmits<{
  navigate: [chapter: Chapter];
  more: [event: Event];
}>();

const titleText = computed(() => getChapterDisplayTitle(props.chapter, props.book || undefined));
const showInProgressPill = computed(
  () =>
    !props.selecting && !props.managing && props.status === 'inProgress' && props.percent !== null,
);
const isReadonlyRow = computed(() => !!props.managing && !props.selecting);
const rowRole = computed(() => (isReadonlyRow.value ? undefined : 'button'));
const rowTabindex = computed(() => (isReadonlyRow.value ? undefined : 0));

const onRowActivate = () => {
  if (isReadonlyRow.value || props.isLoading) return;
  emit('navigate', props.chapter);
};
</script>

<template>
  <div
    class="vt-row vt-row--chapter"
    :class="{
      'vt-row--active': isSelected,
      'vt-row--checked': selecting && checked,
      'vt-row--readonly': isReadonlyRow,
      'vt-row--loading': isLoading,
    }"
    :role="rowRole"
    :tabindex="rowTabindex"
    @click="onRowActivate"
    @keydown.enter.space.prevent="onRowActivate"
  >
    <span v-if="isSelected" class="vt-active-bar" aria-hidden="true" />
    <span class="vt-chap-lead">
      <i
        v-if="isLoading"
        class="pi pi-spinner pi-spin vt-loading-icon"
        role="status"
        :aria-label="t('readerUi.chapterLoading')"
      />
      <ChapterBatchCheck v-else-if="selecting" :state="checked ? 'all' : 'none'" />
      <ChapterProgressRing v-else :status="status" :percent="percent" />
    </span>

    <span class="vt-chap-title">{{ titleText }}</span>

    <ChapterBatchBadge v-if="selecting" :chapter-id="chapter.id" :active="true">
      <span class="vt-row-count" :style="{ color: statusTextColor }">
        {{ statusLabel }}
      </span>
    </ChapterBatchBadge>
    <span v-else-if="showInProgressPill" class="vt-row-pct">{{ percent }}%</span>

    <button
      v-if="managing && !selecting"
      type="button"
      class="vt-row-more"
      :aria-label="t('readerUi.chapterActions')"
      @click.stop="$emit('more', $event)"
      @keydown.enter.stop
      @keydown.space.stop
    >
      <i class="pi pi-ellipsis-v" aria-hidden="true" />
    </button>
  </div>
</template>

<style scoped>
.vt-row--chapter {
  position: relative;
  display: flex;
  align-items: flex-start;
  gap: 10px;
  width: 100%;
  padding: 8px 10px;
  border-radius: 8px;
  background: transparent;
  color: var(--moon-50-opacity-82);
  font-size: 13px;
  cursor: pointer;
  text-align: left;
  transition:
    background 150ms cubic-bezier(0.4, 0, 0.2, 1),
    color 150ms cubic-bezier(0.4, 0, 0.2, 1);
}

.vt-row--chapter:hover {
  background: var(--white-opacity-4);
  color: var(--moon-opacity-95);
}

.vt-row--readonly {
  cursor: default;
}

.vt-row--readonly:hover {
  background: var(--white-opacity-2);
}

.vt-row--loading {
  pointer-events: none;
  opacity: 0.85;
}

.vt-row--active {
  background: linear-gradient(90deg, var(--tsukuyomi-opacity-20), var(--tsukuyomi-opacity-8));
  color: var(--moon-opacity-95);
  font-weight: 500;
}

.vt-row--active:hover {
  background: linear-gradient(90deg, var(--tsukuyomi-opacity-24), var(--tsukuyomi-opacity-10));
}

.vt-row--checked {
  background: var(--primary-opacity-12);
}

.vt-active-bar {
  position: absolute;
  left: 0;
  top: 6px;
  bottom: 6px;
  width: 2.5px;
  border-radius: 0 3px 3px 0;
  background: var(--tsukuyomi-300);
}

.vt-chap-lead {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  margin-top: 2px;
  flex-shrink: 0;
}

.vt-loading-icon {
  font-size: 13px;
  color: var(--tsukuyomi-300);
}

.vt-chap-title {
  flex: 1;
  min-width: 0;
  line-height: 1.38;
  display: -webkit-box;
  -webkit-line-clamp: 2;
  line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
  word-break: break-word;
  overflow-wrap: anywhere;
}

.vt-row-pct {
  margin-top: 1px;
  padding: 1px 6px;
  border-radius: 5px;
  background: var(--tsukuyomi-opacity-15);
  color: var(--tsukuyomi-200);
  font-family: 'JetBrains Mono', monospace;
  font-size: 11px;
  line-height: 1.35;
  font-variant-numeric: tabular-nums;
  flex-shrink: 0;
}

.vt-row-count {
  margin-top: 2px;
  font-family: 'JetBrains Mono', monospace;
  font-size: 11px;
  color: var(--moon-50-opacity-55);
  font-variant-numeric: tabular-nums;
  flex-shrink: 0;
}
</style>

<style scoped src="./tablet-tree-more.css"></style>
