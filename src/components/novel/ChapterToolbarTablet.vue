<script setup lang="ts">
import { useI18n } from 'vue-i18n';
import { resolveAppLocale } from 'src/models/locale';
import { formatWordCount } from 'src/utils/format';

/**
 * 平板专用章节头部：参考 tablet 手写稿——标题行 + 状态行 + 右侧动作区。
 *
 * 与 ChapterToolbar（桌面/手机）相比：
 *   - 不再把 undo/redo/搜索/导出/术语/角色/记忆/快捷键 同屏塞进工具栏；
 *     次级动作通过右侧常驻 rail（在 BookDetailsTablet 里）+ 底部浮动操作条触发，
 *     桌面工具栏内容靠右侧 `...` 溢出菜单承接。
 *   - 主要信息聚焦：章节标题（serif）+ "共 N 段 · 已译 M · 约 X 字" 状态行
 *     + 右侧三件套：模型芯片 / 批量翻译 / 设置齿轮。
 */
import { computed, ref } from 'vue';
import Menu from 'primevue/menu';
import type { MenuItem, MenuItemCommandEvent } from 'primevue/menuitem';
import type { Chapter, Novel, Paragraph } from 'src/models/novel';
import { getChapterDisplayTitle } from 'src/utils';
import { countChapterProgress } from 'src/services/agent-base/chapters/chapter-progress';

const { t, locale } = useI18n();

interface TranslationStatus {
  hasNone: boolean;
  hasAll: boolean;
}

const props = defineProps<{
  selectedChapter: Chapter | null;
  book: Novel | null;
  canUndo: boolean;
  canRedo: boolean;
  selectedChapterParagraphs: Paragraph[];
  translatedCharCount: number;
  modelName: string;
  translationStatus: TranslationStatus;
  translationButtonLabel: string;
  translationButtonMenuItems: MenuItem[];
  isTranslatingChapter: boolean;
  isPolishingChapter: boolean;
  isSearchVisible: boolean;
  usedTermCount: number;
  usedCharacterCount: number;
  usedMemoryCount: number;
}>();

const emit = defineEmits<{
  (e: 'undo'): void;
  (e: 'redo'): void;
  (e: 'toggleExport', event: Event): void;
  (e: 'toggleTermPopover', event: Event): void;
  (e: 'toggleCharacterPopover', event: Event): void;
  (e: 'toggleMemoryPopover', event: Event): void;
  (e: 'translationButtonClick'): void;
  (e: 'toggleSearch'): void;
  (e: 'toggleKeyboardShortcuts', event: Event): void;
  (e: 'toggleSpecialInstructions', event: Event): void;
}>();

const overflowMenuRef = ref<{ toggle: (event: Event) => void } | null>(null);

/**
 * 溢出菜单里打开的弹层（导出、术语、角色、记忆、快捷键）锚定到 ⋮ 按钮：
 * 菜单项在点击后随菜单关闭消失，锚定到它会让弹层悬在半空、箭头指向空处。
 * 弹层只读取事件的 currentTarget 作为锚点。
 */
let overflowAnchor: Element | null = null;
const anchoredToOverflow = (event?: Event): Event =>
  overflowAnchor
    ? ({ currentTarget: overflowAnchor } as unknown as Event)
    : (event ?? new Event('click'));

/**
 * 菜单项里打开另一个弹层时，等这次点击派发完再打开：PrimeVue Popover 在 document 上常驻
 * click 冒泡监听，若在点击途中就打开，同一次点击冒泡到 document 时，点击目标（菜单项）
 * 既不在弹层里也不在锚点 ⋮ 按钮里，会被当成点了外面立刻关掉，弹层闪一下就没了。
 */
const openFromOverflow =
  (open: (event: Event) => void) =>
  ({ originalEvent }: MenuItemCommandEvent) => {
    const event = anchoredToOverflow(originalEvent);
    setTimeout(() => open(event), 0);
  };
const translateMenuRef = ref<{ toggle: (event: Event) => void } | null>(null);

const stats = computed(() =>
  countChapterProgress(props.selectedChapterParagraphs, props.book?.targetLanguage ?? 'zh-CN'),
);

const translatedCharLabel = computed(() => {
  const count = props.translatedCharCount;
  return t('readerUi.approxCharacters', {
    count: formatWordCount(count, resolveAppLocale(locale.value)),
  });
});

const title = computed(() =>
  props.selectedChapter
    ? getChapterDisplayTitle(props.selectedChapter, props.book || undefined)
    : t('readerUi.notSelectedChapter'),
);

const overflowMenuItems = computed<MenuItem[]>(() => [
  {
    label: t('readerUi.undo'),
    icon: 'pi pi-undo',
    disabled: !props.canUndo,
    command: () => emit('undo'),
  },
  {
    label: t('readerUi.redo'),
    icon: 'pi pi-refresh',
    disabled: !props.canRedo,
    command: () => emit('redo'),
  },
  { separator: true },
  {
    label: props.isSearchVisible ? t('readerUi.closeSearch') : t('readerUi.searchReplace'),
    icon: props.isSearchVisible ? 'pi pi-search-minus' : 'pi pi-search',
    command: () => emit('toggleSearch'),
  },
  {
    label: t('readerUi.exportChapter'),
    icon: 'pi pi-file-export',
    command: openFromOverflow((event) => emit('toggleExport', event)),
  },
  { separator: true },
  {
    label: t('readerUi.termsCount', { count: props.usedTermCount }),
    icon: 'pi pi-bookmark',
    command: openFromOverflow((event) => emit('toggleTermPopover', event)),
  },
  {
    label: t('readerUi.charactersCount', { count: props.usedCharacterCount }),
    icon: 'pi pi-user',
    command: openFromOverflow((event) => emit('toggleCharacterPopover', event)),
  },
  {
    label: t('readerUi.memoriesCount', { count: props.usedMemoryCount }),
    icon: 'pi pi-lightbulb',
    command: openFromOverflow((event) => emit('toggleMemoryPopover', event)),
  },
  { separator: true },
  {
    label: t('readerUi.shortcuts'),
    icon: 'pi pi-info-circle',
    command: openFromOverflow((event) => emit('toggleKeyboardShortcuts', event)),
  },
]);

const onOverflowToggle = (event: Event) => {
  if (event.currentTarget instanceof Element) overflowAnchor = event.currentTarget;
  overflowMenuRef.value?.toggle(event);
};
const onTranslateMenuToggle = (event: Event) => translateMenuRef.value?.toggle(event);

const translateBusy = computed(() => props.isTranslatingChapter || props.isPolishingChapter);
const translateIcon = computed(() => {
  if (translateBusy.value) return 'pi pi-spin pi-spinner';
  return props.translationStatus.hasAll ? 'pi pi-sparkles' : 'pi pi-play';
});
const translateDisabled = computed(
  () => translateBusy.value || !props.selectedChapterParagraphs.length,
);
const showTranslateCaret = computed(() => !props.translationStatus.hasNone);
</script>

<template>
  <div class="chapter-toolbar-tablet">
    <div class="ctt-main">
      <div class="ctt-text">
        <h1 class="ctt-title" :title="title">{{ title }}</h1>
        <div class="ctt-stats">
          <span>{{ t('readerUi.totalParagraphs', { count: stats.total }) }}</span>
          <span class="ctt-stats-sep">·</span>
          <span>{{ t('readerUi.translatedParagraphs', { count: stats.translated }) }}</span>
          <span class="ctt-stats-sep">·</span>
          <span>{{ translatedCharLabel }}</span>
        </div>
      </div>

      <div class="ctt-actions">
        <span class="ctt-chip">
          <i class="pi pi-sparkles" aria-hidden="true" />
          {{ modelName }}
        </span>

        <div class="ctt-primary">
          <button
            type="button"
            class="ctt-primary-main"
            :disabled="translateDisabled"
            @click="emit('translationButtonClick')"
          >
            <i :class="['pi', translateIcon]" aria-hidden="true" />
            {{ translationButtonLabel }}
          </button>
          <button
            v-if="showTranslateCaret"
            type="button"
            class="ctt-primary-caret"
            :disabled="translateDisabled"
            :aria-label="t('readerUi.moreTranslationActions')"
            @click="onTranslateMenuToggle"
          >
            <i class="pi pi-chevron-down" aria-hidden="true" />
          </button>
          <Menu ref="translateMenuRef" :model="translationButtonMenuItems" popup />
        </div>

        <button
          type="button"
          class="ui-btn ui-btn--ghost ui-btn--sm ui-btn--icon"
          :title="t('readerUi.chapterSettings')"
          @click="(event: Event) => emit('toggleSpecialInstructions', event)"
        >
          <i class="pi pi-cog" aria-hidden="true" />
        </button>

        <button
          type="button"
          class="ui-btn ui-btn--ghost ui-btn--sm ui-btn--icon"
          :title="t('readerUi.moreActions')"
          @click="onOverflowToggle"
        >
          <i class="pi pi-ellipsis-v" aria-hidden="true" />
        </button>
        <Menu ref="overflowMenuRef" :model="overflowMenuItems" popup />
      </div>
    </div>
  </div>
</template>

<style scoped>
.chapter-toolbar-tablet {
  padding: 14px 22px 12px;
  border-bottom: 1px solid var(--white-opacity-6);
  background: var(--night-300-opacity-72); /* token: night-300 @ 72% */
  backdrop-filter: blur(12px);
  -webkit-backdrop-filter: blur(12px);
  flex-shrink: 0;
}

.ctt-main {
  display: flex;
  align-items: center;
  gap: 16px;
  min-width: 0;
}

.ctt-text {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.ctt-title {
  margin: 0;
  font-family: 'Noto Serif JP', 'Songti SC', serif;
  font-size: 18px;
  font-weight: 600;
  line-height: 1.25;
  letter-spacing: -0.01em;
  color: var(--primary-200); /* token: primary-200 */
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.ctt-stats {
  display: flex;
  align-items: center;
  gap: 6px;
  font-family: 'JetBrains Mono', monospace;
  font-size: 11px;
  color: var(--moon-50-opacity-55);
  letter-spacing: 0.02em;
  flex-wrap: wrap;
}

.ctt-stats-sep {
  opacity: 0.45;
}

.ctt-actions {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-shrink: 0;
}

.ctt-chip {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 4px 10px;
  background: var(--tsukuyomi-opacity-14); /* token: tsukuyomi-500 @ 14% */
  border: 1px solid var(--tsukuyomi-opacity-28); /* token: tsukuyomi-500 @ 28% */
  border-radius: 999px;
  font-size: 11px;
  font-weight: 500;
  color: var(--tsukuyomi-200); /* token: tsukuyomi-200 */
  white-space: nowrap;
}

.ctt-chip i {
  font-size: 10px;
}

/* 主动作按钮——直接对齐手机端 .mbr-strip-btn 的视觉（半透明 slate 填充 +
   细边 + 浅色文字 + 8px 圆角），只把尺寸按平板稍微放大。SplitButton 的结构
   在 PrimeVue 下样式过重，这里改成纯 <button> + 独立 caret 以保持一致观感。*/
.ctt-primary {
  display: inline-flex;
  align-items: stretch;
  /* 按钮系统：主按钮（主操作 + 下拉箭头） */
  background: var(--btn-primary-bg);
  border: 1px solid var(--btn-primary-border);
  border-radius: var(--btn-radius);
  overflow: hidden;
  transition: all 150ms cubic-bezier(0.4, 0, 0.2, 1);
}

.ctt-primary:hover {
  background: var(--btn-primary-hover-bg);
  border-color: var(--btn-primary-hover-border);
}

.ctt-primary-main,
.ctt-primary-caret {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 6px 12px;
  background: transparent;
  border: none;
  color: var(--btn-primary-color);
  font-family: inherit;
  font-size: 0.8rem;
  font-weight: 500;
  cursor: pointer;
  white-space: nowrap;
  transition: color 150ms cubic-bezier(0.4, 0, 0.2, 1);
}

.ctt-primary-main:disabled,
.ctt-primary-caret:disabled {
  opacity: 0.5;
  cursor: default;
}

.ctt-primary-main i {
  font-size: 11px;
}

.ctt-primary-caret {
  padding: 6px 8px;
  border-left: 1px solid var(--btn-primary-border);
}

.ctt-primary-main:hover:not(:disabled),
.ctt-primary-caret:hover:not(:disabled) {
  color: var(--btn-primary-hover-color);
}

.ctt-primary-caret i {
  font-size: 10px;
}
</style>
