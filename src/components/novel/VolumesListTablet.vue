<script setup lang="ts">
import { computed, ref } from 'vue';
import { useI18n } from 'vue-i18n';
import Menu from 'primevue/menu';
import Skeleton from 'primevue/skeleton';
import type { MenuItem } from 'primevue/menuitem';
import { resolveAppLocale } from 'src/models/locale';
import type { Volume, Chapter, Novel } from 'src/models/novel';
import type { ChapterStatus } from 'src/utils/chapter-status';
import { getVolumeDisplayTitle } from 'src/utils';
import {
  canNavigateToChapter,
  isSelectedChapterLoading,
  buildVolumeActionMenuItems,
  buildChapterActionMenuItems,
} from 'src/components/novel/volumes-list-utils';
import TabletChapterRow from 'src/components/novel/TabletChapterRow.vue';
import ChapterBatchCheck from 'src/components/novel/chapter-batch/ChapterBatchCheck.vue';
import { useChapterBatchRows } from 'src/composables/book-details/useChapterBatch';

/**
 * 平板阅读器侧栏章节目录：无外框全宽排布，卷头使用合法交互容器 + 旋转箭头 + 衬线卷名 +
 * 卷完成进度；章节行以 1px 树形引导线缩进、支持最多 2 行标题与微型进度环。
 * 日常阅读隐藏行尾 ⋮，仅在管理模式（managing）显示；与批量多选（selecting）互斥。
 */
const { t, locale } = useI18n();

const props = defineProps<{
  volumes: Volume[];
  book: Novel | null;
  selectedChapterId: string | null;
  isPageLoading?: boolean;
  isLoadingChapterContent?: boolean;
  managing?: boolean;
  reorderDisabled?: boolean;
  isVolumeExpanded: (volumeId: string) => boolean;
  chapterStatus: (chapterId: string) => ChapterStatus;
  chapterStatusPercent: (chapterId: string) => number | null;
  chapterStatusTextColor: (chapterId: string) => string;
  chapterStatusLabel: (chapterId: string) => string;
  volumeDoneCount: (volume: Volume) => number;
  hasProgressData?: boolean;
}>();

const scrollContainer = ref<HTMLElement | null>(null);
defineExpose({ scrollContainer });

const emit = defineEmits<{
  (e: 'toggle-volume', volumeId: string): void;
  (e: 'navigate-to-chapter', chapter: Chapter): void;
  (e: 'edit-volume', volume: Volume): void;
  (e: 'delete-volume', volume: Volume): void;
  (e: 'edit-chapter', chapter: Chapter): void;
  (e: 'delete-chapter', chapter: Chapter): void;
  (
    e: 'move-chapter',
    payload: { chapter: Chapter; volumeId: string; index: number; direction: 'up' | 'down' },
  ): void;
}>();

type ActionTarget =
  | { kind: 'volume'; volume: Volume }
  | { kind: 'chapter'; chapter: Chapter; volumeId: string; index: number; chaptersLen: number };

const actionMenuRef = ref<{ toggle: (event: Event) => void } | null>(null);
const actionTarget = ref<ActionTarget | null>(null);

// 与 BooksPageTablet 的 ⋮ 菜单 dispatch 模板结构一致；callback 闭包不同无法抽成工厂
// fallow-ignore-next-line code-duplication
const actionMenuItems = computed<MenuItem[]>(() => {
  const target = actionTarget.value;
  if (!target) return [];
  if (target.kind === 'volume') {
    return buildVolumeActionMenuItems(
      {
        onEdit: () => emit('edit-volume', target.volume),
        onDelete: () => emit('delete-volume', target.volume),
      },
      resolveAppLocale(locale.value),
    );
  }
  return buildChapterActionMenuItems(
    {
      canMoveUp: !props.reorderDisabled && target.index > 0,
      canMoveDown: !props.reorderDisabled && target.index < target.chaptersLen - 1,
      onEdit: () => emit('edit-chapter', target.chapter),
      onMoveUp: () =>
        emit('move-chapter', {
          chapter: target.chapter,
          volumeId: target.volumeId,
          index: target.index,
          direction: 'up',
        }),
      onMoveDown: () =>
        emit('move-chapter', {
          chapter: target.chapter,
          volumeId: target.volumeId,
          index: target.index,
          direction: 'down',
        }),
      onDelete: () => emit('delete-chapter', target.chapter),
    },
    resolveAppLocale(locale.value),
  );
});

const openVolumeActions = (event: Event, volume: Volume) => {
  actionTarget.value = { kind: 'volume', volume };
  actionMenuRef.value?.toggle(event);
};

const openChapterActions = (
  event: Event,
  chapter: Chapter,
  volumeId: string,
  index: number,
  chaptersLen: number,
) => {
  actionTarget.value = { kind: 'chapter', chapter, volumeId, index, chaptersLen };
  actionMenuRef.value?.toggle(event);
};

const { selecting, isChecked, volumeCheckState, toggleVolumeSelection, toggleIfSelecting } =
  useChapterBatchRows();

const handleNavigateToChapter = (chapter: Chapter) => {
  if (toggleIfSelecting(chapter.id)) return;
  if (props.managing) return;
  if (
    !canNavigateToChapter(
      {
        isLoadingChapterContent: props.isLoadingChapterContent,
        selectedChapterId: props.selectedChapterId,
      },
      chapter.id,
    )
  ) {
    return;
  }
  emit('navigate-to-chapter', chapter);
};

const isChapterLoading = (chapterId: string) =>
  isSelectedChapterLoading(
    {
      isLoadingChapterContent: props.isLoadingChapterContent,
      selectedChapterId: props.selectedChapterId,
    },
    chapterId,
  );

const chaptersOf = (vol: Volume) => vol.chapters ?? [];
const volumeTotal = (vol: Volume) => vol.chapters?.length ?? 0;
const isVolumeAllDone = (vol: Volume) => {
  const total = volumeTotal(vol);
  return !!props.hasProgressData && total > 0 && props.volumeDoneCount(vol) >= total;
};
const volumeBadgeText = (vol: Volume) => {
  const total = volumeTotal(vol);
  if (props.hasProgressData && total > 0) {
    return `${props.volumeDoneCount(vol)}/${total}`;
  }
  return t('readerUi.chapterCount', { count: total });
};
</script>

<template>
  <div ref="scrollContainer" class="vt-tree">
    <div v-if="isPageLoading" class="vt-loading">
      <Skeleton height="36px" class="vt-skeleton" />
      <Skeleton height="32px" class="vt-skeleton" />
      <Skeleton height="32px" class="vt-skeleton" />
      <Skeleton height="32px" class="vt-skeleton" />
    </div>

    <template v-else-if="volumes.length > 0">
      <div v-for="vol in volumes" :key="vol.id" class="vt-volume-block">
        <div
          class="vt-row vt-row--vol"
          :class="{ 'vt-row--vol-open': isVolumeExpanded(vol.id) }"
          role="button"
          tabindex="0"
          :aria-expanded="isVolumeExpanded(vol.id)"
          @click="emit('toggle-volume', vol.id)"
          @keydown.enter.prevent="emit('toggle-volume', vol.id)"
          @keydown.space.prevent="emit('toggle-volume', vol.id)"
        >
          <i
            class="pi pi-chevron-right vt-vol-chevron"
            :class="{ 'vt-vol-chevron--open': isVolumeExpanded(vol.id) }"
            aria-hidden="true"
          />
          <ChapterBatchCheck
            v-if="selecting"
            :state="volumeCheckState(vol)"
            :title="t('taskQueueUi.batch.selectVolume')"
            @click.stop="toggleVolumeSelection(vol)"
          />
          <span class="vt-vol-title">{{ getVolumeDisplayTitle(vol, book) }}</span>
          <span class="vt-vol-badge" :class="{ 'vt-vol-badge--done': isVolumeAllDone(vol) }">
            {{ volumeBadgeText(vol) }}
          </span>
          <button
            v-if="managing && !selecting"
            type="button"
            class="vt-row-more"
            :aria-label="t('readerUi.volumeActions')"
            @click.stop="(event: Event) => openVolumeActions(event, vol)"
            @keydown.enter.stop
            @keydown.space.stop
          >
            <i class="pi pi-ellipsis-v" aria-hidden="true" />
          </button>
        </div>

        <div
          v-if="isVolumeExpanded(vol.id) && chaptersOf(vol).length > 0"
          class="vt-chapters-group"
        >
          <TabletChapterRow
            v-for="(ch, chIdx) in chaptersOf(vol)"
            :key="ch.id"
            :chapter="ch"
            :is-selected="selectedChapterId === ch.id"
            :is-loading="isChapterLoading(ch.id)"
            :book="book"
            :status="chapterStatus(ch.id)"
            :percent="chapterStatusPercent(ch.id)"
            :status-text-color="chapterStatusTextColor(ch.id)"
            :status-label="chapterStatusLabel(ch.id)"
            :managing="managing"
            :selecting="selecting"
            :checked="isChecked(ch.id)"
            @navigate="handleNavigateToChapter"
            @more="
              (event: Event) => openChapterActions(event, ch, vol.id, chIdx, chaptersOf(vol).length)
            "
          />
        </div>
      </div>
    </template>

    <div v-else class="vt-empty">
      <i class="pi pi-folder-open" aria-hidden="true" />
      <span>{{ t('readerUi.noStructure') }}</span>
    </div>

    <Menu ref="actionMenuRef" :model="actionMenuItems" popup />
  </div>
</template>

<style scoped>
.vt-tree {
  flex: 1;
  min-height: 0;
  display: flex;
  flex-direction: column;
  padding: 4px 10px 14px;
  overflow-y: auto;
  overflow-x: hidden;
  scrollbar-width: thin;
  scrollbar-color: var(--white-opacity-20) transparent;
}

.vt-tree::-webkit-scrollbar {
  width: 5px;
}

.vt-tree::-webkit-scrollbar-thumb {
  background: var(--white-opacity-20);
  border-radius: 3px;
}

.vt-loading {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 6px 2px;
}

.vt-skeleton {
  border-radius: 8px;
}

.vt-volume-block {
  margin-bottom: 6px;
}

.vt-row--vol {
  display: flex;
  align-items: center;
  gap: 8px;
  width: 100%;
  padding: 8px 10px;
  border-radius: 8px;
  background: transparent;
  color: var(--moon-opacity-95);
  cursor: pointer;
  text-align: left;
  transition: background 150ms cubic-bezier(0.4, 0, 0.2, 1);
}

.vt-row--vol:hover {
  background: var(--white-opacity-4);
}

.vt-row--vol-open {
  background: var(--white-opacity-3);
}

.vt-vol-chevron {
  font-size: 11px;
  color: var(--tsukuyomi-300-opacity-85);
  flex-shrink: 0;
  transition: transform 160ms cubic-bezier(0.4, 0, 0.2, 1);
}

.vt-vol-chevron--open {
  transform: rotate(90deg);
}

.vt-vol-title {
  flex: 1;
  min-width: 0;
  font-family: 'Noto Serif JP', 'Songti SC', 'STSong', 'SimSun', serif;
  font-size: 13px;
  font-weight: 600;
  letter-spacing: -0.005em;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.vt-vol-badge {
  padding: 1px 6px;
  border-radius: 5px;
  background: var(--white-opacity-4);
  font-family: 'JetBrains Mono', monospace;
  font-size: 11px;
  color: var(--moon-50-opacity-55);
  font-variant-numeric: tabular-nums;
  flex-shrink: 0;
}

.vt-vol-badge--done {
  color: #a7d1b0;
  background: rgba(167, 209, 176, 0.1);
}

.vt-chapters-group {
  display: flex;
  flex-direction: column;
  gap: 2px;
  margin: 4px 0 2px 14px;
  padding-left: 10px;
  border-left: 1px solid var(--white-opacity-8);
}

.vt-empty {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 8px;
  padding: 24px 16px;
  color: var(--moon-50-opacity-45);
  font-size: 12px;
}

.vt-empty i {
  font-size: 20px;
  opacity: 0.6;
}
</style>

<style scoped src="./tablet-tree-more.css"></style>
