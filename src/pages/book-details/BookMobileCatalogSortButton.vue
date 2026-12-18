<script setup lang="ts">
import { computed } from 'vue';
import { useI18n } from 'vue-i18n';
import { injectBookDetailsPage } from 'src/composables/book-details/useBookDetailsPage';

/**
 * 手机端目录排序切换按钮（共享片段），供概览章节页签与阅读器章节目录抽屉复用。
 * 样式由 BookDetailsMobile.vue 的非 scoped 样式表（.mbd-link-btn*）提供。
 */
const { t } = useI18n();
const ctx = injectBookDetailsPage();

const sortIcon = computed(() =>
  ctx.isCatalogReversed.value ? 'pi-sort-amount-down' : 'pi-sort-amount-down-alt',
);
const sortText = computed(() =>
  ctx.isCatalogReversed.value ? t('readerUi.catalogSortDesc') : t('readerUi.catalogSortAsc'),
);
const sortAriaLabel = computed(() =>
  ctx.isCatalogReversed.value ? t('readerUi.catalogSortToAsc') : t('readerUi.catalogSortToDesc'),
);
</script>

<template>
  <button
    type="button"
    class="mbd-link-btn"
    :class="{ 'mbd-link-btn--active': ctx.isCatalogReversed.value }"
    :aria-pressed="ctx.isCatalogReversed.value"
    :aria-label="sortAriaLabel"
    @click="ctx.toggleCatalogSortOrder()"
  >
    <i class="pi" :class="sortIcon" aria-hidden="true" />{{ sortText }}
  </button>
</template>
