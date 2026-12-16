<script setup lang="ts">
import { computed } from 'vue';
import { useI18n } from 'vue-i18n';
import { injectBooksTabletPage } from 'src/composables/books-page/useBooksTabletPage';
import BooksTabletVolumeCard from './BooksTabletVolumeCard.vue';
import type { Volume } from 'src/models/novel';

/**
 * 平板书库详情章节目录：头部工具栏（全部展开/收起 + 新建卷/章 + 管理）+ 按卷分区卡片列表。
 * 单卷卡片拆分到 BooksTabletVolumeCard；样式由 BooksPageTablet.vue 提供。
 */
const { t: i18nT } = useI18n();
const t = injectBooksTabletPage();

const book = computed(() => t.selectedBook.value);
const chapterTotal = computed(() => (book.value ? t.ctx.getTotalChapters(book.value) : 0));
const volumes = computed(() => book.value?.volumes ?? []);
const hasVolumes = computed(() => volumes.value.length > 0);

const editBtnClass = computed(() => ({
  'tl-chapters-edit-btn--on': t.editMode.value,
}));
const editBtnTitle = computed(() =>
  t.editMode.value ? i18nT('libraryUi.finishEditing') : i18nT('libraryUi.manageChapters'),
);
const editBtnText = computed(() =>
  t.editMode.value ? i18nT('libraryUi.done') : i18nT('libraryUi.manage'),
);
const toggleAllText = computed(() =>
  t.allVolumesExpanded.value ? i18nT('libraryUi.collapseAll') : i18nT('libraryUi.expandAll'),
);
const volKey = (volume: Volume, vi: number) => volume.id ?? vi;
</script>

<template>
  <section v-if="book" class="tl-chapters">
    <header class="tl-chapters-head">
      <span class="tl-chapters-title">
        {{ i18nT('libraryUi.chapterCatalog') }} · {{ chapterTotal }}
      </span>
      <span v-if="t.isLoadingProgress.value" class="tl-chapters-loading">
        <i class="pi pi-spin pi-spinner" aria-hidden="true" />
        {{ i18nT('libraryUi.computingProgress') }}
      </span>

      <div class="tl-chapters-tools">
        <button
          v-if="hasVolumes"
          type="button"
          class="tl-chapters-tool-btn tl-chapters-tool-btn--ghost"
          data-testid="tl-toggle-all-vols"
          @click="t.toggleAllVolumes"
        >
          {{ toggleAllText }}
        </button>
        <button
          type="button"
          class="tl-chapters-tool-btn"
          data-testid="tl-add-vol"
          :title="i18nT('readerUi.addVolume')"
          @click="t.openAddVolume"
        >
          <i class="pi pi-plus" aria-hidden="true" />
          <span>{{ i18nT('readerUi.volumeUnit', 1) }}</span>
        </button>
        <button
          type="button"
          class="tl-chapters-tool-btn"
          data-testid="tl-add-chap"
          :title="i18nT('readerUi.addChapter')"
          @click="t.openAddChapter"
        >
          <i class="pi pi-plus" aria-hidden="true" />
          <span>{{ i18nT('readerUi.chapterUnit', 1) }}</span>
        </button>
        <button
          type="button"
          class="tl-chapters-edit-btn"
          :class="editBtnClass"
          :aria-pressed="t.editMode.value"
          :title="editBtnTitle"
          data-testid="tl-manage-btn"
          @click="t.toggleEditMode"
        >
          <span>{{ editBtnText }}</span>
        </button>
      </div>
    </header>

    <div v-if="hasVolumes" class="tl-vol-list">
      <BooksTabletVolumeCard
        v-for="(volume, vi) in volumes"
        :key="volKey(volume, vi)"
        :book="book"
        :volume="volume"
        :volume-index="vi"
      />
    </div>

    <div v-else class="tl-chapters-empty">
      <i class="pi pi-book" aria-hidden="true" /> {{ i18nT('libraryUi.noChapters') }}
    </div>
  </section>
</template>
