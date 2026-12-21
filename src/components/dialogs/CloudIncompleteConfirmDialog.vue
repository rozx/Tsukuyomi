<template>
  <AdaptiveDialog
    :visible="visible"
    :header="dialogHeader"
    :eyebrow="t('syncUi.cloud.incompleteDialog.eyebrow')"
    desktop-width="min(540px, 92vw)"
    :closable="dialogClosable"
    :dismissable-mask="dialogClosable"
    :close-on-escape="dialogClosable"
    :sheet-dismiss-on-mask-click="dialogClosable"
    @update:visible="handleVisibleChange"
  >
    <div v-if="isSwitchMode" class="space-y-3 text-sm text-moon/85">
      <p class="leading-relaxed">{{ switchDescText }}</p>

      <div
        v-if="hasBookPreview"
        class="rounded-lg border border-white/10 bg-white/[0.03] px-3 py-2 text-xs text-moon/75 space-y-1"
      >
        <ul class="list-disc pl-4 space-y-0.5">
          <li v-for="title in bookPreviewList" :key="title" class="truncate">
            {{ title }}
          </li>
        </ul>
        <p v-if="hasMoreBooks" class="text-moon/55 pl-4">{{ moreBooksText }}</p>
      </div>

      <div
        v-if="isHydrating"
        class="space-y-1.5 rounded-lg border border-primary-500/30 bg-primary-500/10 p-3"
        role="status"
        aria-live="polite"
        data-testid="cloud-switch-hydration-progress"
      >
        <ProgressBar
          :value="progressValue"
          :mode="progressMode"
          :show-value="false"
          style="height: 0.375rem"
        />
        <p class="text-xs text-moon/85">{{ progressText }}</p>
      </div>

      <div
        v-if="hydrationError"
        role="alert"
        class="rounded-lg border border-red-500/40 bg-red-500/10 p-3 text-xs text-red-200 leading-relaxed"
      >
        {{ hydrationErrorText }}
      </div>
    </div>

    <div v-else-if="isFallbackMode" class="space-y-3 text-sm text-moon/85">
      <p class="leading-relaxed">{{ fallbackReasonText }}</p>

      <div
        class="rounded-lg border border-amber-500/35 bg-amber-500/10 px-3 py-2.5 text-xs text-amber-100 space-y-1.5"
      >
        <p class="font-medium">{{ summaryLineText }}</p>
        <ul v-if="hasBookPreview" class="list-disc pl-4 space-y-0.5 text-amber-100/85">
          <li v-for="title in bookPreviewList" :key="title" class="truncate">
            {{ title }}
          </li>
        </ul>
        <p v-if="hasMoreBooks" class="text-amber-100/70 pl-4">{{ moreBooksText }}</p>
      </div>

      <p class="text-xs text-moon/70 leading-relaxed">{{ fallbackHintText }}</p>

      <label
        for="cloud-incomplete-clear-markers"
        class="flex items-start gap-2.5 pt-1 cursor-pointer select-none text-xs text-moon/85"
      >
        <Checkbox
          v-model="clearMarkersChecked"
          input-id="cloud-incomplete-clear-markers"
          binary
          class="mt-0.5"
        />
        <span class="leading-relaxed">
          {{ t('syncUi.cloud.incompleteDialog.clearMarkersLabel') }}
        </span>
      </label>
    </div>

    <template #footer>
      <div v-if="isSwitchMode" class="flex flex-wrap justify-end gap-2 w-full">
        <Button
          severity="secondary"
          text
          :disabled="isHydrating"
          :label="t('syncUi.cloud.incompleteDialog.cancelBtn')"
          data-testid="cloud-incomplete-cancel-btn"
          @click="cancelPrompt"
        />
        <Button
          severity="warn"
          outlined
          :disabled="isHydrating"
          :label="t('syncUi.cloud.incompleteDialog.switchDirectBtn')"
          data-testid="cloud-switch-direct-btn"
          @click="confirmSwitchDirect"
        />
        <Button
          icon="pi pi-cloud-download"
          :loading="isHydrating"
          :disabled="isHydrating"
          :label="t('syncUi.cloud.incompleteDialog.switchHydrateBtn')"
          data-testid="cloud-switch-hydrate-btn"
          @click="confirmSwitchHydrate"
        />
      </div>

      <div v-else-if="isFallbackMode" class="flex flex-wrap justify-end gap-2 w-full">
        <Button
          severity="secondary"
          text
          :label="t('syncUi.cloud.incompleteDialog.cancelBtn')"
          data-testid="cloud-incomplete-cancel-btn"
          @click="cancelPrompt"
        />
        <Button
          severity="warn"
          :label="t('syncUi.cloud.incompleteDialog.proceedLocalBtn')"
          data-testid="cloud-incomplete-proceed-btn"
          @click="confirmFallback"
        />
      </div>
    </template>
  </AdaptiveDialog>
</template>

<script setup lang="ts">
import { computed } from 'vue';
import Button from 'primevue/button';
import Checkbox from 'primevue/checkbox';
import ProgressBar from 'primevue/progressbar';
import { useI18n } from 'vue-i18n';
import AdaptiveDialog from 'src/components/layout/AdaptiveDialog.vue';
import {
  computeCloudHydrationProgressPercent,
  formatCloudHydrationProgressText,
  useCloudIncompletePromptState,
} from 'src/composables/useCloudIncompletePrompt';

const MAX_LISTED_BOOKS = 5;

const { t } = useI18n();
const {
  activePrompt,
  isHydrating,
  hydrationProgress,
  hydrationError,
  clearMarkersChecked,
  confirmFallback,
  confirmSwitchHydrate,
  confirmSwitchDirect,
  cancelPrompt,
} = useCloudIncompletePromptState();

const visible = computed(() => activePrompt.value !== null);
const dialogClosable = computed(() => !isHydrating.value);
const isSwitchMode = computed(() => activePrompt.value?.mode === 'switch');
const isFallbackMode = computed(() => activePrompt.value?.mode === 'fallback');

const dialogHeader = computed(() => {
  const prompt = activePrompt.value;
  if (!prompt) return '';
  if (prompt.mode === 'switch') {
    return t('syncUi.cloud.incompleteDialog.switchHeader');
  }
  return prompt.context === 'gist-sync'
    ? t('syncUi.cloud.incompleteDialog.fallbackHeaderGist')
    : t('syncUi.cloud.incompleteDialog.fallbackHeaderExport');
});

const summaryCounts = computed(() => {
  const s = activePrompt.value?.summary;
  return {
    books: s?.bookCount ?? 0,
    chapters: s?.chapterCount ?? 0,
    memories: s?.memoryBookCount ?? 0,
  };
});

const switchDescText = computed(() =>
  t('syncUi.cloud.incompleteDialog.switchDesc', summaryCounts.value),
);

const summaryLineText = computed(() =>
  t('syncUi.cloud.incompleteDialog.summaryLine', summaryCounts.value),
);

const bookPreviewList = computed(() =>
  (activePrompt.value?.summary.bookTitles ?? []).slice(0, MAX_LISTED_BOOKS),
);
const hasBookPreview = computed(() => bookPreviewList.value.length > 0);

const remainingBookCount = computed(() =>
  Math.max(0, (activePrompt.value?.summary.bookTitles.length ?? 0) - MAX_LISTED_BOOKS),
);
const hasMoreBooks = computed(() => remainingBookCount.value > 0);
const moreBooksText = computed(() =>
  t('syncUi.cloud.incompleteDialog.booksListMore', { count: remainingBookCount.value }),
);

const fallbackReasonText = computed(() => {
  const prompt = activePrompt.value;
  if (!prompt || prompt.mode !== 'fallback') return '';
  switch (prompt.reason) {
    case 'cloud_locked':
      return t('syncUi.cloud.incompleteDialog.reasonLocked');
    case 'different_account':
      return t('syncUi.cloud.incompleteDialog.reasonDifferentAccount');
    case 'cloud_disabled':
    default:
      return t('syncUi.cloud.incompleteDialog.reasonDisabled');
  }
});

const fallbackHintText = computed(() => {
  const prompt = activePrompt.value;
  if (!prompt || prompt.mode !== 'fallback') return '';
  return prompt.context === 'gist-sync'
    ? t('syncUi.cloud.incompleteDialog.fallbackHintGist')
    : t('syncUi.cloud.incompleteDialog.fallbackHintExport');
});

const progressPercent = computed(() =>
  computeCloudHydrationProgressPercent(hydrationProgress.value),
);
const progressValue = computed(() => progressPercent.value ?? undefined);
const progressMode = computed(() =>
  progressPercent.value === null ? 'indeterminate' : 'determinate',
);
const progressText = computed(() => formatCloudHydrationProgressText(hydrationProgress.value, t));
const hydrationErrorText = computed(() =>
  hydrationError.value
    ? t('syncUi.cloud.incompleteDialog.hydratingFailed', { error: hydrationError.value })
    : '',
);

function handleVisibleChange(nextVisible: boolean) {
  if (!nextVisible) {
    cancelPrompt();
  }
}
</script>
