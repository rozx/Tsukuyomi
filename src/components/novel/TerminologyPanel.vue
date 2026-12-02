<script setup lang="ts">
import { ref, computed, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import { localizedErrorMessage } from 'src/utils/localized-error';
import { resolveAppLocale } from 'src/models/locale';
import Button from 'primevue/button';
import DataView from 'primevue/dataview';
import EntityDeleteConfirmDialog from 'src/components/dialogs/EntityDeleteConfirmDialog.vue';
import InputGroup from 'primevue/inputgroup';
import InputGroupAddon from 'primevue/inputgroupaddon';
import ConfirmDialog from 'primevue/confirmdialog';
import { useConfirm } from 'primevue/useconfirm';
import Checkbox from 'primevue/checkbox';
import InputText from 'primevue/inputtext';
import SettingCard from './SettingCard.vue';
import type { Novel, Terminology } from 'src/models/novel';
import TermEditDialog from 'src/components/dialogs/TermEditDialog.vue';
import AppMessage from 'src/components/common/AppMessage.vue';
import { useToastWithHistory } from 'src/composables/useToastHistory';
import { useFilePicker } from 'src/composables/dialogs/useFilePicker';
import { useToolbarExpand } from 'src/composables/useToolbarExpand';
import {
  MANUAL_ENTITY_WRITE,
  entityIssueMessageKey,
  undoEntityCreate,
} from 'src/composables/book-details/manual-entity-edits';
import { useEntityFileImport } from 'src/composables/book-details/useEntityFileImport';
import { TerminologyService } from 'src/services/terminology-service';
import {
  deleteEntities,
  deleteEntity,
  writeEntity,
} from 'src/services/agent-base/worldbuilding/entities';
import type { EntityWriteIssue } from 'src/services/agent-base/worldbuilding/entities';
import { restoreEntitySnapshots } from 'src/services/agent-base/worldbuilding/entity-restore';
import { getNameTranslation } from 'src/services/localization/selection';
import { hasDuplicateEntityNames } from 'src/services/localization/entity-identity';
import { v4 } from 'uuid';

const props = defineProps<{
  book: Novel | null;
}>();

const { t, locale } = useI18n();
// 搜索关键词
const searchQuery = ref('');

// 工具栏展开状态（移动端）
const isToolbarExpanded = ref(false);

// 将术语转换为显示格式
const allTerminologies = computed(() => {
  if (!props.book?.terminologies) {
    return [];
  }
  return props.book.terminologies.map((term) => ({
    id: term.id,
    name: term.name,
    description: term.description,
    translation: getNameTranslation(term, props.book?.targetLanguage ?? 'zh-CN')?.translation ?? '',
  }));
});

// 过滤后的术语列表
const terminologies = computed(() => {
  if (!searchQuery.value.trim()) {
    return allTerminologies.value;
  }

  const query = searchQuery.value.toLowerCase().trim();
  return allTerminologies.value.filter((term) => {
    const name = term.name.toLowerCase();
    const translation = term.translation.toLowerCase();
    const description = (term.description || '').toLowerCase();
    return name.includes(query) || translation.includes(query) || description.includes(query);
  });
});

const showAddDialog = ref(false);
const showEditDialog = ref(false);
const selectedTerminology = ref<Terminology | null>(null);

// 工具栏展开图标/标题、空状态文案、导出可用性：把模板内联三元与 || 收敛为 computed
const { toolbarExpandIcon, toolbarExpandTitle } = useToolbarExpand(isToolbarExpanded);
const emptyStateText = computed(() =>
  searchQuery.value ? t('panelUi.noTermMatches') : t('panelUi.noTerms'),
);
const canExportTerms = computed(
  () => !!props.book?.terminologies && props.book.terminologies.length > 0,
);

const hasNameConflicts = computed(() => hasDuplicateEntityNames(props.book?.terminologies ?? []));
const toast = useToastWithHistory();
const confirm = useConfirm();
const isSaving = ref(false);
const isDeleting = ref(false);
const showDeleteConfirm = ref(false);
const deletingTerminology = ref<{
  id: string;
  name: string;
  description?: string | undefined;
  translation: string;
} | null>(null);

// 批量操作相关状态
const bulkActionMode = ref(false);
const selectedTermIds = ref<Set<string>>(new Set());

// 批量模式时自动展开工具栏
watch(bulkActionMode, (v) => {
  if (v) isToolbarExpanded.value = true;
});

// 文件输入引用（用于导入 JSON）
const { fileInputRef, triggerFilePicker: handleImport, createFileSelectHandler } = useFilePicker();

// 打开添加对话框
const openAddDialog = () => {
  showAddDialog.value = true;
};

// 打开编辑对话框
const openEditDialog = (terminology: (typeof terminologies.value)[number]) => {
  // 从 book 中找到完整的术语对象
  const fullTerminology = props.book?.terminologies?.find((t) => t.id === terminology.id);
  if (!fullTerminology) {
    console.warn('未找到术语:', terminology.id);
    return;
  }
  selectedTerminology.value = fullTerminology;
  showEditDialog.value = true;
};

// 构造更新字段（仅当与现有值不同时才写入）；去空白与校验由基底完成
const buildTermUpdates = (
  data: { name: string; translation: string; description: string },
  existing: Terminology,
): { name?: string; translation?: string; description?: string } => {
  const updates: { name?: string; translation?: string; description?: string } = {};
  if (data.name.trim() !== existing.name) {
    updates.name = data.name;
  }
  if (
    data.translation.trim() !==
    (getNameTranslation(existing, props.book?.targetLanguage ?? 'zh-CN')?.translation ?? '')
  ) {
    updates.translation = data.translation;
  }
  if (data.description.trim() !== (existing.description || '')) {
    updates.description = data.description;
  }
  return updates;
};

// 基底没通过校验 / 没找到条目时的提示
const showSaveIssue = (issue: EntityWriteIssue): void => {
  toast.add({
    severity: 'error',
    summary: t('panelUi.saveFailed'),
    detail: t(entityIssueMessageKey('term', issue) ?? 'panelUi.unknownTermSave'),
    life: 3000,
  });
};

// 新增术语分支：翻译和描述可以留空，由 AI 在翻译时填充
const addTerm = async (
  book: Novel,
  data: { name: string; translation: string; description: string },
): Promise<void> => {
  const bookId = book.id;
  const result = await writeEntity(
    'term',
    bookId,
    book.targetLanguage ?? 'zh-CN',
    { input: data },
    { mode: 'create', ...MANUAL_ENTITY_WRITE },
  );
  if (!result.ok) {
    showSaveIssue(result.issue);
    return;
  }
  const termId = result.entity.id;

  toast.add({
    severity: 'success',
    summary: t('panelUi.saved'),
    detail: t('panelUi.termAdded', { name: result.entity.name }),
    life: 3000,
    onRevert: () => undoEntityCreate('term', bookId, termId),
  });

  showAddDialog.value = false;
};

// 更新现有术语分支
const updateTerm = async (
  book: Novel,
  existing: Terminology,
  data: { name: string; translation: string; description: string },
): Promise<void> => {
  const bookId = book.id;
  const restoreOperationId = v4();
  const result = await writeEntity(
    'term',
    bookId,
    book.targetLanguage ?? 'zh-CN',
    { id: existing.id, input: buildTermUpdates(data, existing) },
    { mode: 'update', ...MANUAL_ENTITY_WRITE },
  );
  if (!result.ok) {
    showSaveIssue(result.issue);
    return;
  }
  const snapshots = result.previous ? [result.previous] : [];

  toast.add({
    severity: 'success',
    summary: t('panelUi.saved'),
    detail: t('panelUi.termUpdated', { name: result.entity.name }),
    life: 3000,
    onRevert: () => restoreEntitySnapshots(bookId, 'term', snapshots, restoreOperationId),
  });

  showEditDialog.value = false;
  selectedTerminology.value = null;
};

// 实现保存逻辑
const handleSave = async (data: { name: string; translation: string; description: string }) => {
  if (!props.book) {
    toast.add({
      severity: 'error',
      summary: t('panelUi.saveFailed'),
      detail: t('panelUi.noBook'),
      life: 3000,
    });
    return;
  }

  isSaving.value = true;

  try {
    if (showAddDialog.value) {
      await addTerm(props.book, data);
    } else if (showEditDialog.value && selectedTerminology.value) {
      await updateTerm(props.book, selectedTerminology.value, data);
    }
  } catch (error) {
    console.error('保存术语失败:', error);
    toast.add({
      severity: 'error',
      summary: t('panelUi.saveFailed'),
      detail: localizedErrorMessage(
        error,
        resolveAppLocale(locale.value),
        'panelUi.unknownTermSave',
      ),
      life: 3000,
    });
  } finally {
    isSaving.value = false;
  }
};

// 打开删除确认对话框
const openDeleteConfirm = (terminology: (typeof terminologies.value)[number]) => {
  deletingTerminology.value = terminology;
  showDeleteConfirm.value = true;
};

// 确认删除术语
const confirmDeleteTerm = async () => {
  if (!props.book || !deletingTerminology.value || isDeleting.value) {
    return;
  }

  const terminology = deletingTerminology.value;
  isDeleting.value = true;

  try {
    const restoreBookId = props.book.id;
    const restoreOperationId = v4();

    const result = await deleteEntity('term', restoreBookId, terminology.id);
    if (!result.ok) {
      toast.add({
        severity: 'error',
        summary: t('panelUi.deleteFailed'),
        detail: t('panelUi.termMissing'),
        life: 3000,
      });
      return;
    }
    // 删除之前的副本用于撤销
    const termSnapshot = result.previous;

    toast.add({
      severity: 'success',
      summary: t('panelUi.deleted'),
      detail: t('panelUi.termDeleted', { name: terminology.name }),
      life: 3000,
      onRevert: () =>
        restoreEntitySnapshots(restoreBookId, 'term', [termSnapshot], restoreOperationId),
    });

    showDeleteConfirm.value = false;
    deletingTerminology.value = null;
  } catch (error) {
    console.error('删除术语失败:', error);
    toast.add({
      severity: 'error',
      summary: t('panelUi.deleteFailed'),
      detail: localizedErrorMessage(
        error,
        resolveAppLocale(locale.value),
        'panelUi.unknownTermDelete',
      ),
      life: 3000,
    });
  } finally {
    isDeleting.value = false;
  }
};

// 删除术语（保留兼容性，调用新的删除确认函数）
const handleDelete = (terminology: (typeof terminologies.value)[number]) => {
  if (!props.book) {
    toast.add({
      severity: 'error',
      summary: t('panelUi.deleteFailed'),
      detail: t('panelUi.noBook'),
      life: 3000,
    });
    return;
  }
  openDeleteConfirm(terminology);
};

// 切换批量操作模式
const toggleBulkActionMode = () => {
  bulkActionMode.value = !bulkActionMode.value;
  if (!bulkActionMode.value) {
    selectedTermIds.value.clear();
  }
};

// 处理单个术语的选中状态
const handleTermCheck = (checked: boolean, termId?: string) => {
  if (!termId) return;
  if (checked) {
    selectedTermIds.value.add(termId);
  } else {
    selectedTermIds.value.delete(termId);
  }
};

// 全选/取消全选
const toggleSelectAll = () => {
  if (selectedTermIds.value.size === terminologies.value.length) {
    selectedTermIds.value.clear();
  } else {
    selectedTermIds.value = new Set(terminologies.value.map((t) => t.id));
  }
};

// 计算是否全选
const isAllSelected = computed(() => {
  return (
    terminologies.value.length > 0 && selectedTermIds.value.size === terminologies.value.length
  );
});

// 计算是否有部分选中
const isIndeterminate = computed(() => {
  return selectedTermIds.value.size > 0 && selectedTermIds.value.size < terminologies.value.length;
});

// 批量删除
const handleBulkDelete = () => {
  if (!props.book || selectedTermIds.value.size === 0) return;

  const selectedCount = selectedTermIds.value.size;
  const selectedNames = terminologies.value
    .filter((t) => selectedTermIds.value.has(t.id))
    .map((t) => t.name)
    .slice(0, 3);

  const restoreBookId = props.book.id;
  const restoreOperationId = v4();
  const idsToDelete = Array.from(selectedTermIds.value);
  confirm.require({
    group: 'terminology',
    get message() {
      return t('panelUi.bulkDeleteQuestion', {
        count: selectedCount,
        names: selectedNames.join(t('panelUi.separator')),
        more: selectedCount > 3 ? t('panelUi.moreNames', { count: selectedCount }) : '',
      });
    },
    get header() {
      return t('panelUi.confirmBulkDelete');
    },
    icon: 'pi pi-exclamation-triangle',
    rejectProps: {
      get label() {
        return t('panelUi.cancel');
      },
      severity: 'secondary',
    },
    acceptProps: {
      get label() {
        return t('panelUi.delete');
      },
      severity: 'danger',
    },
    accept: () => {
      void (async () => {
        // 一条删不掉不影响其余的；删掉的条目带回删除之前的副本用于撤销
        const { deleted, failedIds } = await deleteEntities('term', restoreBookId, idsToDelete);

        if (deleted.length > 0) {
          toast.add({
            severity: 'success',
            summary: t('panelUi.bulkDeleted'),
            detail: t('panelUi.deletedTerms', { count: deleted.length }),
            life: 3000,
            onRevert: () =>
              restoreEntitySnapshots(restoreBookId, 'term', deleted, restoreOperationId),
          });
        }

        if (failedIds.length > 0) {
          toast.add({
            severity: 'warn',
            summary: t('panelUi.partialDeleteFailed'),
            detail: t('panelUi.failedTerms', { count: failedIds.length }),
            life: 3000,
          });
        }

        selectedTermIds.value.clear();
        bulkActionMode.value = false;
      })();
    },
  });
};

// 导出术语为 JSON
const handleExport = () => {
  if (!props.book?.terminologies || props.book.terminologies.length === 0) {
    toast.add({
      severity: 'warn',
      summary: t('panelUi.exportFailed'),
      detail: t('panelUi.noExportTerms'),
      life: 3000,
    });
    return;
  }

  try {
    TerminologyService.exportTerminologiesToJson(props.book.terminologies);
    toast.add({
      severity: 'success',
      summary: t('panelUi.exported'),
      detail: t('panelUi.exportedTerms', { count: props.book.terminologies.length }),
      life: 3000,
    });
  } catch (error) {
    toast.add({
      severity: 'error',
      summary: t('panelUi.exportFailed'),
      detail: localizedErrorMessage(
        error,
        resolveAppLocale(locale.value),
        'panelUi.unknownTermExport',
      ),
      life: 5000,
    });
  }
};

// 处理文件选择：读文件之后的写入与撤销经由基底
const handleFileSelect = createFileSelectHandler(
  useEntityFileImport({
    kind: 'term',
    book: () => props.book,
    readFile: (file) => TerminologyService.importTerminologiesFromFile(file),
    text: {
      empty: 'panelUi.noImportTerms',
      imported: 'panelUi.importedTerms',
      unknown: 'panelUi.unknownTermImport',
    },
  }),
);
</script>

<template>
  <div class="terminology-panel h-full flex flex-col">
    <!-- 标题区域 -->
    <div class="panel-header border-b border-white/10">
      <h1 class="panel-title font-semibold text-moon-100">{{ t('panelUi.termTitle') }}</h1>
      <p class="panel-desc text-sm text-moon/70">{{ t('panelUi.termDescription') }}</p>
    </div>

    <!-- 操作栏 -->
    <div
      class="panel-toolbar border-b border-white/10 flex-none bg-surface-900/95 backdrop-blur support-backdrop-blur:bg-surface-900/50 sticky top-0 z-10"
      :class="{ 'toolbar-expanded': isToolbarExpanded }"
    >
      <!-- 移动端紧凑操作栏 -->
      <div class="toolbar-mobile-compact">
        <span class="text-sm text-moon/60">{{
          t('panelUi.termCount', { count: terminologies.length })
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
        <!-- 左侧：搜索栏 / 批量操作控制 -->
        <div v-if="bulkActionMode" class="flex items-center gap-2 flex-shrink-0">
          <Checkbox
            :model-value="isAllSelected"
            :binary="true"
            :indeterminate="isIndeterminate"
            @update:model-value="toggleSelectAll"
          />
          <span class="text-sm text-moon/70 whitespace-nowrap">
            {{ selectedTermIds.size }} / {{ terminologies.length }}
          </span>
        </div>
        <InputGroup v-else class="ui-search search-input-group min-w-0 flex-1">
          <InputGroupAddon>
            <i class="pi pi-search text-base" />
          </InputGroupAddon>
          <InputText
            v-model="searchQuery"
            :placeholder="t('panelUi.termSearch')"
            class="search-input"
          />
          <InputGroupAddon v-if="searchQuery" class="input-action-addon">
            <Button
              icon="pi pi-times"
              class="p-button-text p-button-sm input-action-button"
              @click="searchQuery = ''"
              :title="t('panelUi.clearSearch')"
            />
          </InputGroupAddon>
        </InputGroup>

        <!-- 右侧：操作按钮 -->
        <div class="toolbar-actions">
          <!-- 批量模式下的按钮 -->
          <template v-if="bulkActionMode">
            <Button
              :label="t('panelUi.delete')"
              icon="pi pi-trash"
              class="p-button-danger flex-shrink-0"
              :disabled="selectedTermIds.size === 0"
              @click="handleBulkDelete"
            />
            <Button
              :label="t('panelUi.cancel')"
              icon="pi pi-times"
              class="p-button-text flex-shrink-0"
              @click="toggleBulkActionMode"
            />
          </template>
          <!-- 普通模式下的按钮 -->
          <template v-else>
            <Button
              :label="t('panelUi.batch')"
              icon="pi pi-check-square"
              size="small"
              class="p-button-outlined flex-shrink-0"
              @click="toggleBulkActionMode"
            />
            <Button
              :label="t('panelUi.export')"
              icon="pi pi-upload"
              size="small"
              class="p-button-outlined flex-shrink-0"
              :disabled="!canExportTerms"
              @click="handleExport"
            />
            <Button
              :label="t('panelUi.import')"
              icon="pi pi-download"
              size="small"
              class="p-button-outlined flex-shrink-0"
              @click="handleImport"
            />
            <Button
              :label="t('panelUi.addTerm')"
              icon="pi pi-plus"
              size="small"
              class="p-button-primary flex-shrink-0"
              @click="openAddDialog"
            />
          </template>
        </div>
      </div>
      <AppMessage
        severity="info"
        class="panel-message toolbar-expandable"
        :message="t('panelUi.termAiHint')"
        :closable="false"
      />
    </div>

    <AppMessage
      v-if="hasNameConflicts"
      severity="warn"
      :message="t('books.nameConflict')"
      :closable="false"
      class="m-4"
    />

    <!-- 内容区域 -->
    <div class="flex-1 p-6 min-h-0">
      <!-- 术语列表 -->
      <DataView
        :value="terminologies"
        data-key="id"
        layout="grid"
        :rows="96"
        :paginator="terminologies.length > 0"
        :rows-per-page-options="[96, 144, 192, 288]"
        paginator-template="FirstPageLink PrevPageLink PageLinks NextPageLink LastPageLink RowsPerPageDropdown"
        class="flex-1 flex flex-col min-h-0"
      >
        <template #empty>
          <div class="text-center py-12">
            <i class="pi pi-book text-4xl text-moon/50 mb-4" />
            <p class="text-moon/70">{{ emptyStateText }}</p>
            <Button
              v-if="!searchQuery"
              :label="t('panelUi.firstTerm')"
              icon="pi pi-plus"
              class="p-button-primary mt-4"
              @click="openAddDialog"
            />
          </div>
        </template>

        <template #grid="slotProps">
          <div
            class="grid grid-cols-[repeat(auto-fill,minmax(300px,1fr))] gap-4 pb-4"
            style="grid-template-columns: repeat(auto-fill, minmax(300px, min(1fr, 500px)))"
          >
            <SettingCard
              v-for="terminology in slotProps.items"
              :key="terminology.id"
              :title="terminology.name"
              :description="terminology.description"
              :translations="terminology.translation"
              :show-checkbox="bulkActionMode"
              :checked="selectedTermIds.has(terminology.id)"
              :item-id="terminology.id"
              @edit="openEditDialog(terminology)"
              @delete="handleDelete(terminology)"
              @check="handleTermCheck"
            />
          </div>
        </template>
      </DataView>
    </div>

    <!-- 添加术语对话框 -->
    <TermEditDialog
      :target-language="book?.targetLanguage ?? 'zh-CN'"
      v-model:visible="showAddDialog"
      mode="add"
      :loading="isSaving"
      @save="handleSave"
    />

    <!-- 编辑术语对话框 -->
    <TermEditDialog
      :target-language="book?.targetLanguage ?? 'zh-CN'"
      v-model:visible="showEditDialog"
      mode="edit"
      :term="selectedTerminology"
      :loading="isSaving"
      @save="handleSave"
    />

    <!-- 确认删除对话框 -->
    <EntityDeleteConfirmDialog
      v-model:visible="showDeleteConfirm"
      :name="deletingTerminology?.name ?? null"
      :loading="isDeleting"
      header-key="structureUi.confirmDeleteTerm"
      question-key="structureUi.deleteTermQuestion"
      warning-key="structureUi.cannotUndo"
      @confirm="confirmDeleteTerm"
    />

    <!-- 保留 ConfirmDialog 用于其他可能的确认操作 -->
    <ConfirmDialog group="terminology" />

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

<style scoped>
.terminology-panel {
  display: flex;
  flex-direction: column;
  height: 100%;
}

/* 移动端响应式（本面板独有部分） */
@media (max-width: 640px) {
  .toolbar-row .search-input-group {
    flex: 1 1 100%;
    min-width: 0;
  }

  /* 次要按钮（outlined）只显示图标 */
  .toolbar-actions :deep(.p-button-outlined .p-button-label) {
    display: none;
  }
}

/* 使 DataView 使用 flex 布局，内容可滚动，分页器固定在底部 */
:deep(.p-dataview) {
  display: flex;
  flex-direction: column;
  flex: 1;
  min-height: 0;
  background: transparent !important;
}

:deep(.p-dataview-content) {
  flex: 1;
  overflow-y: auto;
  min-height: 0;
  background: transparent !important;
}

:deep(.p-paginator) {
  flex-shrink: 0;
  margin-top: auto;
}
</style>
