<script setup lang="ts">
import { useI18n } from 'vue-i18n';
import { localizedErrorMessage } from 'src/utils/localized-error';
import { resolveAppLocale } from 'src/models/locale';

import { ref, computed, watch, onMounted, onUnmounted } from 'vue';
import Button from 'primevue/button';
import DataView from 'primevue/dataview';
import AdaptiveDialog from 'src/components/layout/AdaptiveDialog.vue';
import Textarea from 'primevue/textarea';
import InputGroup from 'primevue/inputgroup';
import InputGroupAddon from 'primevue/inputgroupaddon';
import InputText from 'primevue/inputtext';
import Checkbox from 'primevue/checkbox';
import MemoryCard from './MemoryCard.vue';
import MemoryDetailDialog from './MemoryDetailDialog.vue';
import MemoryQueueProgressBanner from './MemoryQueueProgressBanner.vue';
import MemoryListEmptyState from './MemoryListEmptyState.vue';
import DialogFormActions from 'src/components/dialogs/DialogFormActions.vue';
import DialogFormField from 'src/components/dialogs/DialogFormField.vue';
import AppMessage from 'src/components/common/AppMessage.vue';
import type { Novel } from 'src/models/novel';
import type { Memory } from 'src/models/memory';
import { MemoryService } from 'src/services/memory-service';
import {
  deleteMemory,
  importMemories,
  saveMemory,
} from 'src/services/agent-base/worldbuilding/memories';
import type { MemorySaveResult } from 'src/services/agent-base/worldbuilding/memories';
import { memoryIssueMessageKey } from 'src/composables/book-details/manual-entity-edits';
import { LocalizedError } from 'src/utils/localized-error';
import { SettingsService } from 'src/services/settings-service';
import { EmbeddingQueue } from 'src/services/embedding-queue';
import type { EmbeddingQueueProgress } from 'src/services/embedding-queue';
import { useToastWithHistory } from 'src/composables/useToastHistory';
import { useFilePicker } from 'src/composables/dialogs/useFilePicker';
import { isMemoryEmbeddingStale } from 'src/services/memory-service';
import { useToolbarExpand } from 'src/composables/useToolbarExpand';
import {
  NOTE_PANEL_GRID_PAGINATION_CONFIG,
  useAdaptiveGridPagination,
} from 'src/composables/shared/useAdaptiveGridPagination';
import { useLocalEmbeddingEnabled } from 'src/composables/useLocalEmbeddingEnabled';
import {
  isCloudSyncUnlocked,
  preloadBookMemoriesFromCloud,
} from 'src/composables/book-details/useCloudChapterLoader';
const { t, locale } = useI18n();

const props = defineProps<{
  book: Novel | null;
  embedded?: boolean;
}>();

const toast = useToastWithHistory();
const isSaving = ref(false);
const isDeleting = ref(false);
const isLoading = ref(false);

// 嵌入队列进度：仅展示记忆维度，嵌入未生效时队列只留着 pending 不处理，不显示进度
const embeddingEnabled = useLocalEmbeddingEnabled();
const queueProgress = ref<EmbeddingQueueProgress>(EmbeddingQueue.getProgress());
const memoryQueue = computed(() => queueProgress.value.breakdown.memory);
const showProgressBanner = computed(() => {
  if (!embeddingEnabled.value) return false;
  const mem = memoryQueue.value;
  if (mem.remaining > 0) return true;
  return queueProgress.value.running && queueProgress.value.currentTask?.kind === 'memory';
});
const progressPercent = computed(() => {
  const mem = memoryQueue.value;
  if (mem.total === 0) return 0;
  return Math.min(100, Math.round(((mem.completed + mem.failed) / mem.total) * 100));
});
const etaLabel = computed(() => {
  // 混合章节时队列总 ETA 包含章节耗时，仅在无章节剩余时直接显示记忆 ETA
  if (queueProgress.value.breakdown.chapter.remaining > 0) return '';
  const ms = queueProgress.value.etaMs;
  if (ms == null || ms <= 0) return '';
  const sec = Math.ceil(ms / 1000);
  if (sec < 60) return t('memoryUi.etaSeconds', { count: sec });
  return t('memoryUi.etaMinutes', { count: Math.ceil(sec / 60) });
});

// 搜索关键词
const searchQuery = ref('');

// 工具栏展开状态（移动端）
const isToolbarExpanded = ref(false);

// 仅显示未向量化的筛选
const filterUnembeddedOnly = ref(false);

// Memory 列表
const memories = ref<Memory[]>([]);

// 是否有激活的筛选
const hasActiveFilters = computed(() => {
  return searchQuery.value.trim() !== '' || filterUnembeddedOnly.value;
});

function isMemoryUnembedded(memory: Memory): boolean {
  return isMemoryEmbeddingStale(memory);
}

// 混合搜索结果（异步）
const searchResults = ref<Memory[] | null>(null);
const isSearching = ref(false);
const searchRevision = ref(0);
watch([searchQuery, searchRevision], ([query], _previous, onCleanup) => {
  const trimmed = query.trim();
  const bookId = props.book?.id;
  if (!trimmed || !bookId) {
    searchResults.value = null;
    isSearching.value = false;
    return;
  }
  isSearching.value = true;
  let current = true;
  const timer = setTimeout(async () => {
    try {
      const rows = await MemoryService.searchMemories(bookId, trimmed);
      if (current) searchResults.value = rows;
    } catch {
      if (current) searchResults.value = [];
    } finally {
      if (current) isSearching.value = false;
    }
  }, 300);
  // 精排可能晚于下一次查询返回；切书、清空和卸载时也丢弃过期结果。
  onCleanup(() => {
    current = false;
    clearTimeout(timer);
  });
});

// 筛选后的记忆列表
const filteredMemories = computed(() => {
  let result = searchResults.value !== null ? searchResults.value : memories.value;

  if (filterUnembeddedOnly.value) {
    result = result.filter(isMemoryUnembedded);
  }

  return result;
});

// 清除所有筛选
function clearFilters() {
  searchQuery.value = '';
  filterUnembeddedOnly.value = false;
}

// 模板内联三元/|| 收敛为 computed，降低模板圈复杂度
const { toolbarExpandIcon, toolbarExpandTitle } = useToolbarExpand(isToolbarExpanded);
const reEmbedDisabled = computed(
  () => !embeddingEnabled.value || !props.book || memories.value.length === 0,
);
const deletePreviewText = computed(() => {
  const m = deletingMemory.value;
  if (!m) return '';
  return m.summary || m.content.slice(0, 50);
});
const {
  gridRef: panelGridRef,
  pageSize,
  rowsPerPageOptions,
  hasMultiplePages: hasMultipleMemoryPages,
  first: pageFirst,
  onUpdateRows,
} = useAdaptiveGridPagination({
  preset: NOTE_PANEL_GRID_PAGINATION_CONFIG,
  totalItems: () => filteredMemories.value.length,
  resetSources: () => [props.book?.id, searchQuery.value, filterUnembeddedOnly.value],
});
const exportDisabled = computed(() => memories.value.length === 0);
const bookId = computed(() => props.book?.id ?? '');
const addDisabled = computed(() => !props.book);

// 重新向量化本书
const handleReEmbed = async () => {
  if (!props.book) return;
  const added = await EmbeddingQueue.enqueueBacklog(props.book.id);
  if (added > 0) {
    toast.add({
      severity: 'info',
      summary: t('memoryUi.embeddingStarted'),
      detail: t('memoryUi.queuedCount', { count: added }),
      life: 3000,
    });
  } else {
    toast.add({
      severity: 'info',
      summary: t('memoryUi.noEmbeddingNeeded'),
      detail: t('memoryUi.upToDate'),
      life: 3000,
    });
  }
};

const toggleQueuePause = () => {
  if (queueProgress.value.userPaused) {
    EmbeddingQueue.resume();
  } else {
    EmbeddingQueue.pause();
  }
};

// 对话框状态
const showAddDialog = ref(false);
const showDeleteConfirm = ref(false);
const showDetailDialog = ref(false);
const openDetailDialogInEditMode = ref(false);
const selectedMemory = ref<Memory | null>(null);
const deletingMemory = ref<Memory | null>(null);

// 文件输入引用（用于导入 JSON）
const { fileInputRef, triggerFilePicker: handleImport, createFileSelectHandler } = useFilePicker();

// 表单数据
const formData = ref({
  content: '',
  summary: '',
});

// 加载 Memory 列表
let listRequest = 0;
const loadMemories = async () => {
  const request = ++listRequest;
  if (!props.book) {
    memories.value = [];
    isLoading.value = false;
    return;
  }

  isLoading.value = true;
  try {
    if (isCloudSyncUnlocked()) {
      await preloadBookMemoriesFromCloud(props.book.id);
    }
    const allMemories = await MemoryService.getAllMemories(props.book.id);
    if (request === listRequest) memories.value = allMemories;
  } catch (error) {
    if (request !== listRequest) return;
    console.error('加载 Memory 失败:', error);
    toast.add({
      severity: 'error',
      summary: t('memoryUi.loadFailed'),
      detail: t('memoryUi.cannotLoad'),
      life: 3000,
    });
  } finally {
    if (request === listRequest) isLoading.value = false;
  }
};

// 监听书籍变化
let refreshTimer: ReturnType<typeof setTimeout> | null = null;
watch(
  () => props.book?.id,
  () => {
    if (refreshTimer) clearTimeout(refreshTimer);
    memories.value = [];
    selectedMemory.value = null;
    showDetailDialog.value = false;
    loadMemories();
    clearFilters();
  },
  { immediate: true },
);

// 监听 Memory 变更（同步/其他入口写入 IndexedDB 时也能刷新 UI）
let unsubscribeMemoryListener: (() => void) | null = null;

const scheduleRefresh = () => {
  if (refreshTimer) clearTimeout(refreshTimer);
  refreshTimer = setTimeout(() => {
    // 不阻塞 UI：只要当前有 book，就刷新
    void loadMemories();
  }, 200);
};

let unsubscribeQueueProgress: (() => void) | null = null;

onMounted(() => {
  unsubscribeMemoryListener = MemoryService.addMemoryChangeListener((event) => {
    const currentBookId = props.book?.id;
    if (!currentBookId) return;

    // 搜索本身会更新访问时间，不能由此重新触发搜索。
    if (event.detail.bookId !== currentBookId) return;
    if (event.detail.action !== 'accessed' && searchQuery.value.trim()) searchRevision.value++;
    scheduleRefresh();
  });

  unsubscribeQueueProgress = EmbeddingQueue.addEventListener('progress', (e: CustomEvent) => {
    queueProgress.value = e.detail as EmbeddingQueueProgress;
  });
});

onUnmounted(() => {
  listRequest++;
  if (unsubscribeMemoryListener) unsubscribeMemoryListener();
  unsubscribeMemoryListener = null;

  if (unsubscribeQueueProgress) unsubscribeQueueProgress();
  unsubscribeQueueProgress = null;

  if (refreshTimer) clearTimeout(refreshTimer);
  refreshTimer = null;
});

// 打开添加对话框
const openAddDialog = () => {
  formData.value = {
    content: '',
    summary: '',
  };
  showAddDialog.value = true;
};

// 打开详情对话框
const openDetailDialog = (memory: Memory, inEditMode: boolean = false) => {
  selectedMemory.value = memory;
  openDetailDialogInEditMode.value = inEditMode;
  showDetailDialog.value = true;
};

// 打开删除确认对话框
const openDeleteConfirm = (memory: Memory) => {
  if (!props.book) return;
  deletingMemory.value = memory;
  showDeleteConfirm.value = true;
};

// 确认删除 Memory
const confirmDeleteMemory = async () => {
  if (!props.book || !deletingMemory.value || isDeleting.value) return;

  const memory = deletingMemory.value;
  isDeleting.value = true;

  try {
    const result = await deleteMemory(props.book.id, memory.id);
    if (!result.ok) {
      toast.add({
        severity: 'error',
        summary: t('memoryUi.deleteFailed'),
        detail: t('memoryUi.memoryMissing'),
        life: 5000,
      });
      return;
    }

    toast.add({
      severity: 'success',
      summary: t('memoryUi.deleteSuccess'),
      detail: t('memoryUi.deleted', { name: memory.summary || memory.content.slice(0, 20) }),
      life: 3000,
    });

    // 从列表中移除
    memories.value = memories.value.filter((m) => m.id !== memory.id);
    showDeleteConfirm.value = false;
    showDetailDialog.value = false;
    deletingMemory.value = null;
  } catch (error) {
    console.error('删除 Memory 失败:', error);
    toast.add({
      severity: 'error',
      summary: t('memoryUi.deleteFailed'),
      detail: localizedErrorMessage(
        error,
        resolveAppLocale(locale.value),
        'memoryUi.deleteUnknown',
      ),
      life: 5000,
    });
  } finally {
    isDeleting.value = false;
  }
};

function getMemorySaveBookId(): string | null {
  if (!props.book) {
    toast.add({
      severity: 'error',
      summary: t('memoryUi.saveFailed'),
      detail: t('memoryUi.noBook'),
      life: 3000,
    });
    return null;
  }
  return props.book.id;
}

/**
 * 保存一条记忆：内容与摘要的校验、去空白与写入由基底完成。
 * 没通过校验 / 没找到记忆时提示原因并返回 null，对话框里的内容保留。
 */
async function runMemorySave(
  operation: () => Promise<MemorySaveResult>,
): Promise<Extract<MemorySaveResult, { ok: true }> | null> {
  isSaving.value = true;
  try {
    const result = await operation();
    if (result.ok) return result;
    toast.add({
      severity: 'error',
      summary: t('memoryUi.saveFailed'),
      detail: t(memoryIssueMessageKey(result.reason) ?? 'memoryUi.saveUnknown'),
      life: 3000,
    });
  } catch (error) {
    console.error('保存 Memory 失败:', error);
    toast.add({
      severity: 'error',
      summary: t('memoryUi.saveFailed'),
      detail: localizedErrorMessage(error, resolveAppLocale(locale.value), 'memoryUi.saveUnknown'),
      life: 5000,
    });
  } finally {
    isSaving.value = false;
  }
  return null;
}

// 保存 Memory（仅用于添加新记忆）
const handleSave = async () => {
  const bookId = getMemorySaveBookId();
  if (bookId === null) return;
  const saved = await runMemorySave(() =>
    saveMemory(
      bookId,
      { content: formData.value.content, summary: formData.value.summary },
      { mode: 'create' },
    ),
  );
  if (!saved) return;
  const memoryId = saved.memory.id;

  toast.add({
    severity: 'success',
    summary: t('memoryUi.saveSuccess'),
    detail: t('memoryUi.added'),
    life: 3000,
    // 撤销新建：那条记忆已经不在时与以前一样算撤销失败
    onRevert: async () => {
      const undone = await deleteMemory(bookId, memoryId);
      if (!undone.ok) {
        throw new LocalizedError('MEMORY_NOT_FOUND', 'aiEntityFeedback.memoryMissing', {
          id: memoryId,
        });
      }
    },
  });

  showAddDialog.value = false;

  // 重新加载列表
  await loadMemories();
};

// 处理删除（保留兼容性，调用新的删除确认函数）
const handleDelete = (memory: Memory) => {
  if (!props.book) return;
  openDeleteConfirm(memory);
};

// 处理从详情对话框保存记忆
async function handleSaveMemory(memoryId: string, summary: string, content: string) {
  const bookId = getMemorySaveBookId();
  if (bookId === null) return;
  const saved = await runMemorySave(() =>
    saveMemory(bookId, { id: memoryId, content, summary }, { mode: 'update' }),
  );
  if (!saved) return;

  toast.add({
    severity: 'success',
    summary: t('memoryUi.saveSuccess'),
    detail: t('memoryUi.updated'),
    life: 3000,
  });

  // 更新本地数据（基底返回保存之后的记忆）
  const index = memories.value.findIndex((m) => m.id === memoryId);
  if (index !== -1) memories.value[index] = saved.memory;

  // 更新选中的记忆
  if (selectedMemory.value?.id === memoryId) selectedMemory.value = saved.memory;
}

// 导出 Memory 为 JSON
const handleExport = () => {
  if (!props.book || memories.value.length === 0) {
    toast.add({
      severity: 'warn',
      summary: t('memoryUi.exportFailed'),
      detail: t('memoryUi.noExport'),
      life: 3000,
    });
    return;
  }

  try {
    const exportData = memories.value.map((m) => ({
      id: m.id,
      summary: m.summary,
      content: m.content,
      createdAt: m.createdAt,
      lastAccessedAt: m.lastAccessedAt,
    }));

    SettingsService.downloadJson(
      exportData,
      t('memoryUi.exportFilename', {
        title: props.book.title,
        date: new Date().toISOString().split('T')[0]!,
      }),
    );

    toast.add({
      severity: 'success',
      summary: t('memoryUi.exportSuccess'),
      detail: t('memoryUi.exported', { count: memories.value.length }),
      life: 3000,
    });
  } catch (error) {
    toast.add({
      severity: 'error',
      summary: t('memoryUi.exportFailed'),
      detail: localizedErrorMessage(
        error,
        resolveAppLocale(locale.value),
        'memoryUi.exportUnknown',
      ),
      life: 5000,
    });
  }
};

// 处理文件选择
const handleFileSelect = createFileSelectHandler(async (file) => {
  try {
    const importedMemories: unknown = await SettingsService.readJsonFile(file);

    if (!Array.isArray(importedMemories) || importedMemories.length === 0) {
      toast.add({
        severity: 'warn',
        summary: t('memoryUi.importFailed'),
        detail: t('memoryUi.invalidFile'),
        life: 3000,
      });
      return;
    }

    if (!props.book) {
      toast.add({
        severity: 'error',
        summary: t('memoryUi.importFailed'),
        detail: t('memoryUi.noBook'),
        life: 3000,
      });
      return;
    }

    // 内容相同的更新，否则新增；内容或摘要为空的条目跳过
    const { added, updated, skipped } = await importMemories(props.book.id, importedMemories);

    toast.add({
      severity: 'success',
      summary: t('memoryUi.importSuccess'),
      detail: t(skipped > 0 ? 'memoryUi.importedSkipped' : 'memoryUi.imported', {
        count: importedMemories.length,
        added,
        updated,
        skipped,
      }),
      life: 3000,
    });

    // 重新加载列表
    await loadMemories();
  } catch (error) {
    toast.add({
      severity: 'error',
      summary: t('memoryUi.importFailed'),
      detail: localizedErrorMessage(
        error,
        resolveAppLocale(locale.value),
        'memoryUi.importUnknown',
      ),
      life: 5000,
    });
  }
});
</script>

<template>
  <div class="memory-panel h-full flex flex-col">
    <!-- 标题区域（内嵌在设定笔记页签时由外层统一展示） -->
    <div v-if="!embedded" class="panel-header border-b border-white/10">
      <h1 class="panel-title font-semibold text-moon-100">{{ t('memoryUi.title') }}</h1>
      <p class="panel-desc text-sm text-moon/70">{{ t('memoryUi.description') }}</p>
    </div>

    <!-- 操作栏 -->
    <div
      class="panel-toolbar border-b border-white/10 flex-none bg-surface-900/95 backdrop-blur support-backdrop-blur:bg-surface-900/50 sticky top-0 z-10"
      :class="{ 'toolbar-expanded': isToolbarExpanded }"
    >
      <!-- 移动端紧凑操作栏 -->
      <div class="toolbar-mobile-compact">
        <span class="text-sm text-moon/60">{{
          t('memoryUi.count', { count: filteredMemories.length })
        }}</span>
        <Button
          :icon="toolbarExpandIcon"
          size="small"
          class="p-button-text"
          @click="isToolbarExpanded = !isToolbarExpanded"
          :title="toolbarExpandTitle"
        />
      </div>
      <!-- 可折叠内容（搜索 + 操作） -->
      <div class="toolbar-row toolbar-expandable">
        <!-- 左侧：搜索和筛选 -->
        <div class="toolbar-search">
          <!-- 搜索栏 -->
          <InputGroup class="ui-search search-input-group">
            <InputGroupAddon>
              <i class="pi pi-search text-base" />
            </InputGroupAddon>
            <InputText
              v-model="searchQuery"
              :placeholder="t('memoryUi.searchPlaceholder')"
              class="search-input"
            />
            <InputGroupAddon v-if="searchQuery" class="input-action-addon">
              <Button
                icon="pi pi-times"
                class="p-button-text p-button-sm input-action-button"
                @click="searchQuery = ''"
                :title="t('memoryUi.clearSearch')"
              />
            </InputGroupAddon>
          </InputGroup>

          <!-- 仅显示未向量化 -->
          <label class="flex items-center gap-2 text-sm text-moon-100/70 whitespace-nowrap">
            <Checkbox v-model="filterUnembeddedOnly" :binary="true" />
            <span>{{ t('memoryUi.onlyUnembedded') }}</span>
          </label>

          <!-- 清除筛选按钮 -->
          <Button
            v-if="hasActiveFilters"
            icon="pi pi-filter-slash"
            size="small"
            class="p-button-text flex-shrink-0"
            @click="clearFilters"
            :title="t('memoryUi.clearFilters')"
          />
        </div>

        <!-- 右侧：操作按钮 -->
        <div class="toolbar-actions">
          <Button
            :label="t('memoryUi.reembed')"
            icon="pi pi-sync"
            size="small"
            class="p-button-outlined flex-shrink-0"
            :disabled="reEmbedDisabled"
            @click="handleReEmbed"
            :title="t('memoryUi.reembedBook')"
          />
          <Button
            :label="t('memoryUi.export')"
            icon="pi pi-upload"
            size="small"
            class="p-button-outlined flex-shrink-0"
            :disabled="exportDisabled"
            @click="handleExport"
          />
          <Button
            :label="t('memoryUi.import')"
            icon="pi pi-download"
            size="small"
            class="p-button-outlined flex-shrink-0"
            @click="handleImport"
          />
          <Button
            :label="t('memoryUi.addMemory')"
            icon="pi pi-plus"
            size="small"
            class="p-button-primary flex-shrink-0"
            :disabled="addDisabled"
            @click="openAddDialog"
          />
        </div>
      </div>
      <AppMessage
        severity="info"
        class="panel-message toolbar-expandable"
        :message="t('memoryUi.aiHint')"
        :closable="false"
      />
    </div>

    <!-- 嵌入队列进度横幅 -->
    <MemoryQueueProgressBanner
      v-if="showProgressBanner"
      :queue-progress="queueProgress"
      :eta-label="etaLabel"
      :progress-percent="progressPercent"
      @toggle-pause="toggleQueuePause"
    />

    <!-- 内容区域 -->
    <div class="flex-1 flex flex-col p-6 min-h-0">
      <!-- Memory 列表 -->
      <DataView
        v-model:first="pageFirst"
        :value="filteredMemories"
        data-key="id"
        layout="grid"
        :rows="pageSize"
        :paginator="hasMultipleMemoryPages"
        :rows-per-page-options="rowsPerPageOptions"
        paginator-template="FirstPageLink PrevPageLink PageLinks NextPageLink LastPageLink RowsPerPageDropdown"
        class="flex-1 flex flex-col min-h-0"
        @update:rows="onUpdateRows"
      >
        <template #empty>
          <MemoryListEmptyState
            :is-loading="isLoading"
            :has-active-filters="hasActiveFilters"
            :has-query="!!searchQuery"
            :has-book="!!book"
            @clear="clearFilters"
            @add="openAddDialog"
          />
        </template>

        <template #grid="slotProps">
          <div ref="panelGridRef" class="panel-grid">
            <MemoryCard
              v-for="memory in slotProps.items"
              :key="memory.id"
              :memory="memory"
              :book-id="book?.id || ''"
              @click="openDetailDialog"
              @delete="handleDelete"
            />
          </div>
        </template>
      </DataView>
    </div>

    <!-- 添加 Memory 对话框 -->
    <AdaptiveDialog
      v-model:visible="showAddDialog"
      :header="t('memoryUi.addMemory')"
      desktop-width="40rem"
      :eyebrow="t('memoryUi.memoryCategory')"
      :closable="!isSaving"
      :dismissable-mask="!isSaving"
      :close-on-escape="!isSaving"
      :sheet-dismiss-on-mask-click="!isSaving"
    >
      <div class="ef-form">
        <DialogFormField :label="t('memoryUi.summary')" required>
          <InputText
            v-model="formData.summary"
            :placeholder="t('memoryUi.shortDescription')"
            class="w-full"
            :disabled="isSaving"
          />
        </DialogFormField>

        <DialogFormField
          :label="t('memoryUi.content')"
          required
          :hint="t('memoryUi.retrievalHint')"
        >
          <Textarea
            v-model="formData.content"
            :rows="7"
            :placeholder="t('memoryUi.contentPlaceholder')"
            class="w-full"
            :disabled="isSaving"
          />
        </DialogFormField>
      </div>

      <template #footer>
        <div class="ef-footer">
          <Button
            :label="t('memoryUi.cancel')"
            icon="pi pi-times"
            size="small"
            class="p-button-text"
            @click="showAddDialog = false"
            :disabled="isSaving"
          />
          <Button
            :label="t('memoryUi.save')"
            icon="pi pi-check"
            size="small"
            class="p-button-primary"
            :loading="isSaving"
            @click="handleSave"
          />
        </div>
      </template>
    </AdaptiveDialog>

    <!-- 确认删除对话框（与 EntityDeleteConfirmDialog 保持一致风格） -->
    <AdaptiveDialog
      v-model:visible="showDeleteConfirm"
      :header="t('memoryUi.confirmDelete')"
      desktop-width="25rem"
      :eyebrow="t('structureUi.delete')"
      :closable="!isDeleting"
      :dismissable-mask="!isDeleting"
      :close-on-escape="!isDeleting"
      sheet-min-height="auto"
    >
      <div class="space-y-3">
        <p class="text-moon/90 m-0">{{ t('memoryUi.deleteQuestion') }}</p>
        <p v-if="deletingMemory" class="ef-surface px-3 py-2 text-sm text-moon/80 truncate m-0">
          {{ deletePreviewText }}
        </p>
        <p class="text-sm text-moon/70 m-0">{{ t('memoryUi.cannotUndo') }}</p>
      </div>
      <template #footer>
        <DialogFormActions
          :submit-label="t('memoryUi.delete')"
          :loading="isDeleting"
          danger
          @cancel="showDeleteConfirm = false"
          @submit="confirmDeleteMemory"
        />
      </template>
    </AdaptiveDialog>

    <!-- 详情对话框 -->
    <MemoryDetailDialog
      v-model:visible="showDetailDialog"
      :memory="selectedMemory"
      :book-id="bookId"
      :initial-edit-mode="openDetailDialogInEditMode"
      @save="handleSaveMemory"
      @delete="openDeleteConfirm"
    />

    <!-- 隐藏的文件输入 -->
    <input
      ref="fileInputRef"
      type="file"
      accept=".json,.txt"
      class="hidden"
      @change="handleFileSelect"
    />
  </div>
</template>

<!-- 标题区样式（五个设置面板共享），详见 panel-header.css -->
<style scoped src="./panel-header.css"></style>
<!-- 工具栏外壳通用样式（三个设置面板共享），详见 setting-panel.css -->
<style scoped src="./setting-panel.css"></style>
<style scoped src="../dialogs/entity-dialog.css"></style>
<style scoped src="./panel-dataview.css"></style>

<style scoped>
.memory-panel {
  display: flex;
  flex-direction: column;
  height: 100%;
}
</style>
