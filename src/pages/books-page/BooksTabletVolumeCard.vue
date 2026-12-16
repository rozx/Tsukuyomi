<script setup lang="ts">
import { computed } from 'vue';
import { useI18n } from 'vue-i18n';
import { injectBooksTabletPage } from 'src/composables/books-page/useBooksTabletPage';
import { getVolumeDisplayTitle, getChapterDisplayTitle } from 'src/utils/novel-utils';
import ChapterProgressRing from 'src/components/novel/ChapterProgressRing.vue';
import type { Chapter, Novel, Volume } from 'src/models/novel';

/**
 * 平板书库详情单卷分区卡片（卷头 + 进度条 + 卷内响应式章节网格）。
 * 从 BooksTabletChapterTree 抽出以保持模板低复杂度；样式由 BooksPageTablet.vue 提供。
 */
const props = defineProps<{
  book: Novel;
  volume: Volume;
  volumeIndex: number;
}>();

const { t: i18nT } = useI18n();
const t = injectBooksTabletPage();

const chapters = computed(() => props.volume.chapters ?? []);
const chapterCount = computed(() => chapters.value.length);
const isExpanded = computed(() => t.isVolumeExpanded(props.volume.id));
const showGrid = computed(() => isExpanded.value && chapterCount.value > 0);
const showProgressBar = computed(() => t.hasProgressData.value && chapterCount.value > 0);
const isComplete = computed(
  () => showProgressBar.value && t.volDoneCount(props.volume) >= chapterCount.value,
);
const progressBarStyle = computed(() => ({
  width: `${t.volProgressPercent(props.volume)}%`,
}));
const volumeTitle = computed(
  () =>
    getVolumeDisplayTitle(props.volume, props.book) ||
    i18nT('libraryUi.volumeFallback', { count: props.volumeIndex + 1 }),
);
const summaryText = computed(() =>
  showProgressBar.value
    ? i18nT('libraryUi.volumeProgressCount', {
        done: t.volDoneCount(props.volume),
        total: chapterCount.value,
      })
    : i18nT('libraryUi.chapterCount', { count: chapterCount.value }),
);
const cardTabindex = computed(() => (t.editMode.value ? undefined : 0));

const chapKey = (chapter: Chapter, ci: number) => chapter.id ?? ci;
const chapTitle = (chapter: Chapter, ci: number) =>
  getChapterDisplayTitle(chapter, props.book) ||
  i18nT('libraryUi.chapterFallback', { count: ci + 1 });
const chapterIndexLabel = (ci: number) => `#${String(ci + 1).padStart(2, '0')}`;

const chapterMetaLabel = (chapterId: string) => {
  const status = t.chStatus(chapterId);
  if (status === 'done') return i18nT('libraryUi.chapterDone');
  if (status === 'inProgress') {
    const pct = t.chPercent(chapterId);
    return pct !== null
      ? i18nT('libraryUi.chapterInProgressPct', { percent: pct })
      : i18nT('libraryUi.chapterInProgress');
  }
  return i18nT('libraryUi.chapterNotStarted');
};

const chapterMetaClass = (chapterId: string) => `tl-chap-status--${t.chStatus(chapterId)}`;

const onToggle = () => t.toggleVolume(props.volume.id);
const onVolumeMore = (e: Event) => t.openVolumeMenu(e, props.volume);
const onChapterClick = (chapter: Chapter) => t.openChapter(props.book, chapter);
const onChapterMore = (e: Event, chapter: Chapter, ci: number) =>
  t.openChapterMenu(e, chapter, props.volume.id, ci);
</script>

<template>
  <div class="tl-vol-card">
    <div
      class="tl-vol-head"
      :class="{ 'tl-vol-head--open': isExpanded }"
      role="button"
      tabindex="0"
      :aria-expanded="isExpanded"
      @click="onToggle"
      @keydown.enter.prevent="onToggle"
      @keydown.space.prevent="onToggle"
    >
      <i
        class="pi pi-chevron-right tl-vol-chevron"
        :class="{ 'tl-vol-chevron--open': isExpanded }"
        aria-hidden="true"
      />
      <span class="tl-vol-title">{{ volumeTitle }}</span>
      <div v-if="showProgressBar" class="tl-vol-bar" aria-hidden="true">
        <div
          class="tl-vol-bar-fill"
          :class="{ 'tl-vol-bar-fill--done': isComplete }"
          :style="progressBarStyle"
        />
      </div>
      <span class="tl-vol-count" :class="{ 'tl-vol-count--done': isComplete }">
        {{ summaryText }}
      </span>
      <button
        v-if="t.editMode.value"
        type="button"
        class="tl-tree-more-btn"
        :aria-label="i18nT('libraryUi.volumeActions')"
        @click="onVolumeMore"
        @keydown.enter.stop
        @keydown.space.stop
      >
        <i class="pi pi-ellipsis-v" aria-hidden="true" />
      </button>
    </div>

    <div v-if="showGrid" class="tl-vol-grid">
      <div
        v-for="(chapter, ci) in chapters"
        :key="chapKey(chapter, ci)"
        class="tl-chap-card"
        :class="{ 'tl-chap-card--readonly': t.editMode.value }"
        :role="t.chapterRowRole(chapter)"
        :tabindex="cardTabindex"
        @click="onChapterClick(chapter)"
        @keydown.enter.space.prevent="onChapterClick(chapter)"
      >
        <span class="tl-chap-lead">
          <ChapterProgressRing
            :status="t.chStatus(chapter.id)"
            :percent="t.chPercent(chapter.id)"
          />
        </span>
        <div class="tl-chap-body">
          <div class="tl-chap-title">{{ chapTitle(chapter, ci) }}</div>
          <div class="tl-chap-meta">
            <span class="tl-chap-idx">{{ chapterIndexLabel(ci) }}</span>
            <span class="tl-chap-status" :class="chapterMetaClass(chapter.id)">
              {{ chapterMetaLabel(chapter.id) }}
            </span>
          </div>
        </div>
        <button
          v-if="t.editMode.value"
          type="button"
          class="tl-tree-more-btn"
          :aria-label="i18nT('libraryUi.chapterActions')"
          @click="onChapterMore($event, chapter, ci)"
          @keydown.enter.stop
          @keydown.space.stop
        >
          <i class="pi pi-ellipsis-v" aria-hidden="true" />
        </button>
      </div>
    </div>
  </div>
</template>
