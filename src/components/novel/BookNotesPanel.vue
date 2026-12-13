<template>
  <div class="book-notes-panel h-full flex flex-col">
    <!-- 标题区域：窄窗口（<= 640px）由 panel-header.css 隐藏，页签栏位于其外始终可见 -->
    <div class="panel-header notes-panel-header">
      <h1 class="panel-title font-semibold text-moon-100">{{ t('readerUi.notesSetting') }}</h1>
      <p class="panel-desc text-sm text-moon/70">{{ t('readerUi.notesDescription') }}</p>
    </div>

    <!-- 水平页签栏 -->
    <nav
      class="notes-tabs border-b border-white/10"
      role="tablist"
      :aria-label="t('readerUi.notesSetting')"
    >
      <button
        v-for="tab in tabs"
        :key="tab.key"
        :ref="(el) => setTabRef(tab.key, el)"
        type="button"
        role="tab"
        :id="`book-notes-tab-${tab.key}`"
        :aria-selected="activeTab === tab.key"
        :aria-controls="`book-notes-panel-${tab.key}`"
        :tabindex="activeTab === tab.key ? 0 : -1"
        class="notes-tab"
        :class="{ 'notes-tab--active': activeTab === tab.key }"
        @click="selectTab(tab.key)"
        @keydown="handleTabKeydown($event, tab.key)"
      >
        <i :class="tab.icon" class="notes-tab-icon" aria-hidden="true" />
        <span>{{ tab.label }}</span>
        <span v-if="tab.count !== null" class="notes-tab-badge">{{ tab.count }}</span>
      </button>
    </nav>

    <!-- 页签内容区：子面板以 embedded 模式挂载，隐藏重复的 panel-header -->
    <div
      :id="`book-notes-panel-${activeTab}`"
      role="tabpanel"
      :aria-labelledby="`book-notes-tab-${activeTab}`"
      class="flex-1 min-h-0 flex flex-col"
    >
      <component :is="activePanelComponent" :book="book" embedded class="flex-1 min-h-0" />
    </div>
  </div>
</template>

<script setup lang="ts">
/**
 * 书籍「设定笔记」合并面板（桌面 / 平板路由面板，/books/:id/settings/notes?tab=terms|characters|memory）。
 * 将术语、角色与记忆收拢到同一页面并以水平页签区分，保留各子面板全部编辑/搜索/导入导出能力。
 */
import {
  computed,
  onMounted,
  onUnmounted,
  ref,
  watch,
  type Component,
  type ComponentPublicInstance,
} from 'vue';
import { useI18n } from 'vue-i18n';
import TerminologyPanel from './TerminologyPanel.vue';
import CharacterSettingPanel from './CharacterSettingPanel.vue';
import MemoryPanel from './MemoryPanel.vue';
import { MemoryService } from 'src/services/memory-service';
import { BOOK_NOTES_TABS, type BookNotesTab } from 'src/composables/book-details/book-notes-route';
import type { Novel } from 'src/models/novel';

const props = defineProps<{
  book: Novel | null;
  activeTab: BookNotesTab;
}>();

const emit = defineEmits<{
  'update:activeTab': [tab: BookNotesTab];
}>();

const { t } = useI18n();

const memoryCount = ref<number | null>(null);
let memoryCountRequest = 0;

const refreshMemoryCount = async (bookId: string | undefined) => {
  const req = ++memoryCountRequest;
  if (!bookId) {
    memoryCount.value = null;
    return;
  }
  try {
    const count = await MemoryService.countBookMemories(bookId);
    if (req === memoryCountRequest) {
      memoryCount.value = count;
    }
  } catch (error) {
    if (req === memoryCountRequest) {
      console.error('Failed to count book memories:', error);
    }
  }
};

watch(
  () => props.book?.id,
  (bookId) => {
    void refreshMemoryCount(bookId);
  },
  { immediate: true },
);

let unsubscribeMemoryListener: (() => void) | null = null;
onMounted(() => {
  unsubscribeMemoryListener = MemoryService.addMemoryChangeListener((event) => {
    const currentBookId = props.book?.id;
    if (!currentBookId || event.detail.bookId !== currentBookId) return;
    if (event.detail.action === 'accessed') return;
    void refreshMemoryCount(currentBookId);
  });
});

onUnmounted(() => {
  memoryCountRequest++;
  if (unsubscribeMemoryListener) {
    unsubscribeMemoryListener();
    unsubscribeMemoryListener = null;
  }
});

const termsCount = computed<number | null>(() =>
  props.book ? (props.book.terminologies?.length ?? 0) : null,
);
const charactersCount = computed<number | null>(() =>
  props.book ? (props.book.characterSettings?.length ?? 0) : null,
);

const tabs = computed<
  Array<{ key: BookNotesTab; label: string; icon: string; count: number | null }>
>(() => [
  {
    key: 'terms',
    label: t('readerUi.terms'),
    icon: 'pi pi-bookmark',
    count: termsCount.value,
  },
  {
    key: 'characters',
    label: t('readerUi.characters'),
    icon: 'pi pi-users',
    count: charactersCount.value,
  },
  {
    key: 'memory',
    label: t('readerUi.memory'),
    icon: 'pi pi-database',
    count: memoryCount.value,
  },
]);

const PANEL_COMPONENTS: Record<BookNotesTab, Component> = {
  terms: TerminologyPanel,
  characters: CharacterSettingPanel,
  memory: MemoryPanel,
};

const activePanelComponent = computed<Component>(() => PANEL_COMPONENTS[props.activeTab]);

const tabRefs = new Map<BookNotesTab, HTMLButtonElement>();
const setTabRef = (key: BookNotesTab, el: Element | ComponentPublicInstance | null) => {
  if (el instanceof HTMLButtonElement) {
    tabRefs.set(key, el);
  } else {
    tabRefs.delete(key);
  }
};

const selectTab = (tab: BookNotesTab) => {
  if (tab !== props.activeTab) {
    emit('update:activeTab', tab);
  }
};

const handleTabKeydown = (event: KeyboardEvent, currentTab: BookNotesTab) => {
  const currentIndex = BOOK_NOTES_TABS.indexOf(currentTab);
  if (currentIndex < 0) return;

  let nextIndex: number | null = null;
  if (event.key === 'ArrowRight') {
    nextIndex = (currentIndex + 1) % BOOK_NOTES_TABS.length;
  } else if (event.key === 'ArrowLeft') {
    nextIndex = (currentIndex - 1 + BOOK_NOTES_TABS.length) % BOOK_NOTES_TABS.length;
  } else if (event.key === 'Home') {
    nextIndex = 0;
  } else if (event.key === 'End') {
    nextIndex = BOOK_NOTES_TABS.length - 1;
  }

  if (nextIndex === null) return;
  event.preventDefault();
  const nextTab = BOOK_NOTES_TABS[nextIndex]!;
  selectTab(nextTab);
  tabRefs.get(nextTab)?.focus();
};
</script>

<!-- 标题区样式（设置面板共享），详见 panel-header.css -->
<style scoped src="./panel-header.css"></style>
<!-- 水平下划线页签基础样式，详见 underline-tabs.css -->
<style scoped src="../../css/underline-tabs.css"></style>

<style scoped>
.notes-panel-header {
  padding-bottom: 0.5rem;
}

.notes-panel-header .panel-desc {
  margin-bottom: 0;
}

.notes-tabs {
  flex-shrink: 0;
  display: flex;
  align-items: center;
  gap: 1.5rem;
  padding: 0 1.5rem;
  overflow-x: auto;
  scrollbar-width: none;
}

.notes-tabs::-webkit-scrollbar {
  display: none;
}

.notes-tab {
  display: inline-flex;
  align-items: center;
  gap: 0.45rem;
  padding: 0.65rem 0.1rem 0.7rem;
  margin-bottom: -1px;
  font-size: 0.875rem;
}

.notes-tab:focus-visible {
  outline: 2px solid var(--primary-opacity-50);
  outline-offset: -2px;
  border-radius: 4px 4px 0 0;
}

.notes-tab-icon {
  font-size: 0.82rem;
  opacity: 0.85;
}

.notes-tab--active .notes-tab-icon {
  color: var(--tsukuyomi-300);
  opacity: 1;
}

.notes-tab-badge {
  padding: 0 0.4rem;
  border-radius: 999px;
  background: var(--white-opacity-6);
  font-family: 'JetBrains Mono', 'SF Mono', Menlo, Consolas, monospace;
  font-size: 0.7rem;
  line-height: 1.15rem;
  font-variant-numeric: tabular-nums;
  color: var(--moon-50-opacity-65);
}

.notes-tab--active .notes-tab-badge {
  background: var(--tsukuyomi-opacity-14);
  color: var(--tsukuyomi-200);
}

@media (max-width: 640px) {
  .notes-tabs {
    padding: 0 1rem;
    gap: 1.1rem;
  }
}
</style>
