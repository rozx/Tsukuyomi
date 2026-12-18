<script setup lang="ts">
import { useI18n } from 'vue-i18n';

/**
 * 手机端卷 / 章节树（共享片段）。
 *
 * 同时服务于「书籍详情 Overview」的章节标签页与「阅读器章节目录 picker」：
 * - Overview：volumeTag='div'、showRowActions=true，行尾 ⋮ 按钮触发卷 / 章节操作 picker。
 * - Picker：volumeTag='button'、showRowActions=false，仅用于跳转章节。
 *
 * 样式由父级 BookDetailsMobile.vue 的非 scoped 样式表统一提供（mbd-tree* 前缀唯一）。
 */
import { computed } from 'vue';
import { injectBookDetailsPage } from 'src/composables/book-details/useBookDetailsPage';
import type { Chapter, Volume } from 'src/models/novel';
import ChapterBatchCheck from 'src/components/novel/chapter-batch/ChapterBatchCheck.vue';
import ChapterBatchBadge from 'src/components/novel/chapter-batch/ChapterBatchBadge.vue';

const { t } = useI18n();

const ctx = injectBookDetailsPage();

const props = defineProps<{
  activeChapterId: string | null | undefined;
  volumeTag: 'div' | 'button';
  showRowActions?: boolean;
}>();

const emit = defineEmits<{
  navigate: [chapter: Chapter];
  'volume-action': [volume: Volume];
  'chapter-action': [payload: { chapter: Chapter; volumeId: string; index: number }];
}>();

// 模板内三元 / 比较抽到方法，降低段落认知复杂度（CRAP = cyc²+cyc，需压低分支数）
const volumeRole = computed(() => (props.volumeTag === 'div' ? 'button' : undefined));
const folderIcon = (volId: string) =>
  ctx.isVolumeExpanded(volId) ? 'pi-folder-open' : 'pi-folder';
const isActive = (chId: string) => props.activeChapterId === chId;
const volumeRowClass = (volId: string) => [
  'mbd-tree-row',
  'mbd-tree-row--vol',
  { 'mbd-tree-row--vol-open': ctx.isVolumeExpanded(volId) },
];
const chapterRowClass = (chId: string) => [
  'mbd-tree-row',
  'mbd-tree-row--chapter',
  {
    'mbd-tree-row--active': isActive(chId),
    'mbd-tree-row--checked': selecting.value && ctx.chapterBatch.selection.isSelected(chId),
  },
];
// 阻止冒泡：避免点 ⋮ 触发所在行的 click（行 click 会折叠卷 / 跳转章节）
const onVolumeMore = (e: Event, vol: Volume) => {
  e.stopPropagation();
  emit('volume-action', vol);
};
const onChapterMore = (e: Event, chapter: Chapter, volumeId: string, index: number) => {
  e.stopPropagation();
  emit('chapter-action', { chapter, volumeId, index });
};
// 多选只在 Overview 目录（有行操作）中生效，阅读器章节 picker 不受影响
const batch = ctx.chapterBatch;
const selecting = computed(() => !!props.showRowActions && batch.selection.active.value);
const chapterCheckState = (chId: string) => (batch.selection.isSelected(chId) ? 'all' : 'none');
const onChapterClick = (ch: Chapter) => {
  if (selecting.value) batch.selection.toggle(ch.id);
  else emit('navigate', ch);
};
// 多选时 ⋮ 保留占位但不可见、不可点
const moreClass = computed(() => [
  'mbd-tree-row-more',
  { 'mbd-tree-row-more--placeholder': selecting.value },
]);
const moreAttrs = computed(() =>
  selecting.value ? { tabindex: -1, 'aria-hidden': 'true' as const } : {},
);
const onVolumeCheck = (e: Event, vol: Volume) => {
  e.stopPropagation();
  batch.selection.toggleVolume(vol);
};
// 把 || / ?? / ?. 留在脚本侧，避免模板表达式贡献分支复杂度
const chaptersOf = (vol: Volume) => vol.chapters ?? [];
const chapterCount = (vol: Volume) => vol.chapters?.length ?? 0;
</script>

<template>
  <template v-for="vol in ctx.sortedVolumes.value" :key="vol.id">
    <component
      :is="volumeTag"
      :class="volumeRowClass(vol.id)"
      :role="volumeRole"
      @click="ctx.toggleVolumeById(vol.id)"
    >
      <ChapterBatchCheck
        v-if="selecting"
        :state="batch.selection.volumeState(vol)"
        :title="t('taskQueueUi.batch.selectVolume')"
        @click="onVolumeCheck($event, vol)"
      />
      <i v-else class="pi mbd-tree-vol-icon" :class="folderIcon(vol.id)" aria-hidden="true" />
      <span class="mbd-tree-row-title">{{ ctx.getVolumeDisplayTitle(vol, ctx.book.value) }}</span>
      <span class="mbd-tree-row-count">{{
        t('readerUi.chapterCount', { count: chapterCount(vol) })
      }}</span>
      <!-- 多选时 ⋮ 变成不可用的占位，行高与右侧标签位置不变 -->
      <button
        v-if="showRowActions"
        type="button"
        :class="moreClass"
        v-bind="moreAttrs"
        :aria-label="t('readerUi.volumeActions')"
        @click="onVolumeMore($event, vol)"
      >
        <i class="pi pi-ellipsis-v" aria-hidden="true" />
      </button>
    </component>
    <template v-if="ctx.isVolumeExpanded(vol.id)">
      <div
        v-for="(ch, chIdx) in chaptersOf(vol)"
        :key="ch.id"
        :class="chapterRowClass(ch.id)"
        role="button"
        @click="onChapterClick(ch)"
      >
        <ChapterBatchCheck v-if="selecting" :state="chapterCheckState(ch.id)" />
        <i
          v-else
          class="pi mbd-tree-chap-icon"
          :class="ctx.chapterStatusIcon(ch.id)"
          :style="{ color: ctx.chapterStatusColor(ch.id) }"
          aria-hidden="true"
        />
        <span class="mbd-tree-row-title">
          {{ ctx.getChapterDisplayTitle(ch, ctx.book.value || undefined) }}
        </span>
        <!-- 两种模式显示同一个完成度标签；多选时已在队列中的章节换成队列状态 -->
        <ChapterBatchBadge :chapter-id="ch.id" :active="selecting">
          <span class="mbd-tree-row-count" :style="{ color: ctx.chapterStatusTextColor(ch.id) }">
            {{ ctx.chapterStatusLabel(ch.id) }}
          </span>
        </ChapterBatchBadge>
        <button
          v-if="showRowActions"
          type="button"
          :class="moreClass"
          v-bind="moreAttrs"
          :aria-label="t('readerUi.chapterActions')"
          @click="onChapterMore($event, ch, vol.id, chIdx)"
        >
          <i class="pi pi-ellipsis-v" aria-hidden="true" />
        </button>
      </div>
    </template>
  </template>

  <div v-if="ctx.sortedVolumes.value.length === 0" class="mbd-tree-empty">
    <i class="pi pi-folder-open" aria-hidden="true" />
    <span>{{ t('readerUi.noStructure') }}</span>
  </div>
</template>
