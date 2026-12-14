<script setup lang="ts">
import { ref, computed } from 'vue';
import { useI18n } from 'vue-i18n';
import { localizedErrorMessage } from 'src/utils/localized-error';
import { resolveAppLocale } from 'src/models/locale';
import Button from 'primevue/button';
import DataView from 'primevue/dataview';
import EntityDeleteConfirmDialog from 'src/components/dialogs/EntityDeleteConfirmDialog.vue';
import ConfirmDialog from 'primevue/confirmdialog';
import { useConfirm } from 'primevue/useconfirm';
import InputGroup from 'primevue/inputgroup';
import InputGroupAddon from 'primevue/inputgroupaddon';
import InputText from 'primevue/inputtext';
import SettingCard from './SettingCard.vue';
import CharacterEditDialog from 'src/components/dialogs/CharacterEditDialog.vue';
import AppMessage from 'src/components/common/AppMessage.vue';
import { useToastWithHistory } from 'src/composables/useToastHistory';
import { useFilePicker } from 'src/composables/dialogs/useFilePicker';
import { useToolbarExpand } from 'src/composables/useToolbarExpand';
import {
  NOTE_PANEL_GRID_PAGINATION_CONFIG,
  useAdaptiveGridPagination,
} from 'src/composables/shared/useAdaptiveGridPagination';
import {
  MANUAL_ENTITY_WRITE,
  entityIssueMessageKey,
  undoEntityCreate,
} from 'src/composables/book-details/manual-entity-edits';
import { useEntityFileImport } from 'src/composables/book-details/useEntityFileImport';
import { CharacterSettingService } from 'src/services/character-setting-service';
import { deleteEntity, writeEntity } from 'src/services/agent-base/worldbuilding/entities';
import { restoreEntitySnapshots } from 'src/services/agent-base/worldbuilding/entity-restore';
import { getNameTranslation } from 'src/services/localization/selection';
import { hasDuplicateEntityNames } from 'src/services/localization/entity-identity';
import type { Novel, Alias } from 'src/models/novel';
import { v4 } from 'uuid';

const props = defineProps<{
  book: Novel | null;
  embedded?: boolean;
}>();

const { t, locale } = useI18n();
const hasAliasConflicts = computed(() =>
  (props.book?.characterSettings ?? []).some((character) =>
    character.aliases.some(
      (alias, index, aliases) =>
        alias.legacyConflict ||
        aliases.some((other, otherIndex) => otherIndex !== index && other.name === alias.name),
    ),
  ),
);
const hasNameConflicts = computed(() =>
  hasDuplicateEntityNames(props.book?.characterSettings ?? []),
);
const toast = useToastWithHistory();
const confirm = useConfirm();

// 删除相关状态
const isDeleting = ref(false);
const showDeleteConfirm = ref(false);
const deletingCharacter = ref<{
  id: string;
  name: string;
  sex?: 'male' | 'female' | 'other' | undefined;
  description?: string | undefined;
  speakingStyle?: string | undefined;
  translations: string;
  aliases: string[];
  _original: any;
} | null>(null);

// 搜索关键词
const searchQuery = ref('');

// 工具栏展开状态（移动端）
const isToolbarExpanded = ref(false);

// 角色设定列表数据
const allCharacterSettings = computed(() => {
  if (!props.book?.characterSettings) return [];

  return props.book.characterSettings.map((char) => ({
    id: char.id,
    name: char.name,
    sex: char.sex,
    description: char.description,
    speakingStyle: char.speakingStyle,
    translations:
      getNameTranslation(char, props.book?.targetLanguage ?? 'zh-CN')?.translation ?? '',
    aliases: char.aliases.map((a: Alias) => a.name),
    // 保留原始对象引用以便需要时使用
    _original: char,
  }));
});

// 过滤后的角色设定列表
const characterSettings = computed(() => {
  if (!searchQuery.value.trim()) {
    return allCharacterSettings.value;
  }

  const query = searchQuery.value.toLowerCase().trim();
  return allCharacterSettings.value.filter((char) => {
    const name = char.name.toLowerCase();
    const translation = char.translations.toLowerCase();
    const description = (char.description || '').toLowerCase();
    const speakingStyle = (char.speakingStyle || '').toLowerCase();
    const aliases = char.aliases.join(' ').toLowerCase();
    return (
      name.includes(query) ||
      translation.includes(query) ||
      description.includes(query) ||
      speakingStyle.includes(query) ||
      aliases.includes(query)
    );
  });
});

const showDialog = ref(false);
const selectedCharacter = ref<(typeof characterSettings.value)[0] | null>(null);
const isSaving = ref(false);

// 工具栏展开图标/标题、空状态文案、编辑对话框角色：把模板内联三元与 || 收敛为 computed
const { toolbarExpandIcon, toolbarExpandTitle } = useToolbarExpand(isToolbarExpanded);
const {
  gridRef: panelGridRef,
  pageSize,
  rowsPerPageOptions,
  hasMultiplePages,
  first: pageFirst,
  onUpdateRows,
} = useAdaptiveGridPagination({
  preset: NOTE_PANEL_GRID_PAGINATION_CONFIG,
  totalItems: () => characterSettings.value.length,
  resetSources: () => [props.book?.id, searchQuery.value],
});
const emptyStateText = computed(() =>
  searchQuery.value ? t('panelUi.noCharacterMatches') : t('panelUi.noCharacters'),
);
const editDialogCharacter = computed(() => selectedCharacter.value?._original ?? null);
const canExportCharacters = computed(
  () => !!props.book?.characterSettings && props.book.characterSettings.length > 0,
);

// 文件输入引用（用于导入 JSON）
const { fileInputRef, triggerFilePicker: handleImport, createFileSelectHandler } = useFilePicker();

// 打开添加对话框
const openAddDialog = () => {
  selectedCharacter.value = null;
  showDialog.value = true;
};

// 打开编辑对话框
const openEditDialog = (character: (typeof characterSettings.value)[0]) => {
  selectedCharacter.value = character;
  showDialog.value = true;
};

const saveFailedSummary = (editingId: string | undefined) =>
  editingId ? t('panelUi.updateFailed') : t('panelUi.addFailed');

// 处理保存：去空白、校验（名称、翻译、性别、别名）与写入都由基底完成
const handleSave = async (data: {
  name: string;
  sex?: 'male' | 'female' | 'other' | undefined;
  translation: string;
  description: string;
  speakingStyle: string;
  aliases: Array<{ id?: string; name: string; translation: string }>;
}) => {
  if (!props.book) return;

  const bookId = props.book.id;
  const editingId = selectedCharacter.value?.id;
  isSaving.value = true;

  try {
    const result = await writeEntity(
      'character',
      bookId,
      props.book.targetLanguage ?? 'zh-CN',
      { id: editingId, input: data },
      { mode: editingId ? 'update' : 'create', ...MANUAL_ENTITY_WRITE },
    );
    if (!result.ok) {
      const messageKey = entityIssueMessageKey('character', result.issue);
      // 填写的内容不合规是校验提示；条目已不存在等其余情况按保存失败提示
      const invalidInput = messageKey !== null && result.issue !== 'ID_NOT_FOUND';
      toast.add({
        severity: invalidInput ? 'warn' : 'error',
        summary: invalidInput ? t('panelUi.validationFailed') : saveFailedSummary(editingId),
        detail: t(messageKey ?? 'panelUi.unknownError'),
        life: invalidInput ? 3000 : 5000,
      });
      return;
    }
    const { entity, previous } = result;

    if (result.action === 'updated') {
      // 更新之前的副本用于撤销
      const snapshots = previous ? [previous] : [];
      const restoreOperationId = v4();
      toast.add({
        severity: 'success',
        summary: t('panelUi.updated'),
        detail: t('panelUi.characterUpdated', { name: entity.name }),
        life: 3000,
        onRevert: () => restoreEntitySnapshots(bookId, 'character', snapshots, restoreOperationId),
      });
    } else {
      toast.add({
        severity: 'success',
        summary: t('panelUi.added'),
        detail: t('panelUi.characterAdded', { name: entity.name }),
        life: 3000,
        onRevert: () => undoEntityCreate('character', bookId, entity.id),
      });
    }
    showDialog.value = false;
  } catch (error) {
    toast.add({
      severity: 'error',
      summary: saveFailedSummary(editingId),
      detail: localizedErrorMessage(error, resolveAppLocale(locale.value), 'panelUi.unknownError'),
      life: 5000,
    });
  } finally {
    isSaving.value = false;
  }
};

// 打开删除确认对话框
const openDeleteConfirm = (character: (typeof characterSettings.value)[0]) => {
  if (!props.book) return;
  deletingCharacter.value = character;
  showDeleteConfirm.value = true;
};

// 确认删除角色
const confirmDeleteCharacter = async () => {
  if (!props.book || !deletingCharacter.value || isDeleting.value) return;

  const character = deletingCharacter.value;
  isDeleting.value = true;

  try {
    const restoreBookId = props.book.id;
    const restoreOperationId = v4();

    const result = await deleteEntity('character', restoreBookId, character.id);
    if (!result.ok) {
      toast.add({
        severity: 'error',
        summary: t('panelUi.deleteFailed'),
        detail: t('panelUi.characterMissing'),
        life: 5000,
      });
      return;
    }
    // 删除之前的副本用于撤销
    const charToRestore = result.previous;

    toast.add({
      severity: 'success',
      summary: t('panelUi.deleted'),
      detail: t('panelUi.characterDeleted', { name: character.name }),
      life: 3000,
      onRevert: () =>
        restoreEntitySnapshots(restoreBookId, 'character', [charToRestore], restoreOperationId),
    });

    showDeleteConfirm.value = false;
    deletingCharacter.value = null;
  } catch (error) {
    toast.add({
      severity: 'error',
      summary: t('panelUi.deleteFailed'),
      detail: localizedErrorMessage(error, resolveAppLocale(locale.value), 'panelUi.unknownError'),
      life: 5000,
    });
  } finally {
    isDeleting.value = false;
  }
};

// 处理删除（保留兼容性，调用新的删除确认函数）
const handleDelete = (character: (typeof characterSettings.value)[0]) => {
  if (!props.book) return;
  openDeleteConfirm(character);
};

// 导出角色设定为 JSON
const handleExport = () => {
  if (!props.book?.characterSettings || props.book.characterSettings.length === 0) {
    toast.add({
      severity: 'warn',
      summary: t('panelUi.exportFailed'),
      detail: t('panelUi.noExportCharacters'),
      life: 3000,
    });
    return;
  }

  try {
    CharacterSettingService.exportCharacterSettingsToJson(props.book.characterSettings);
    toast.add({
      severity: 'success',
      summary: t('panelUi.exported'),
      detail: t('panelUi.exportedCharacters', { count: props.book.characterSettings.length }),
      life: 3000,
    });
  } catch (error) {
    toast.add({
      severity: 'error',
      summary: t('panelUi.exportFailed'),
      detail: localizedErrorMessage(
        error,
        resolveAppLocale(locale.value),
        'panelUi.unknownCharacterExport',
      ),
      life: 5000,
    });
  }
};

// 处理文件选择：读文件之后的写入与撤销经由基底
const handleFileSelect = createFileSelectHandler(
  useEntityFileImport({
    kind: 'character',
    book: () => props.book,
    readFile: (file) => CharacterSettingService.importCharacterSettingsFromFile(file),
    text: {
      empty: 'panelUi.noImportCharacters',
      imported: 'panelUi.importedCharacters',
      unknown: 'panelUi.unknownCharacterImport',
    },
  }),
);
</script>

<template>
  <div class="character-setting-panel h-full flex flex-col">
    <!-- 标题区域（内嵌在设定笔记页签时由外层统一展示） -->
    <div v-if="!embedded" class="panel-header border-b border-white/10">
      <h1 class="panel-title font-semibold text-moon-100">{{ t('panelUi.characterTitle') }}</h1>
      <p class="panel-desc text-sm text-moon-100/70">{{ t('panelUi.characterDescription') }}</p>
    </div>

    <!-- 操作栏 -->
    <div
      class="panel-toolbar border-b border-white/10 flex-none bg-surface-900/95 backdrop-blur support-backdrop-blur:bg-surface-900/50 sticky top-0 z-10"
      :class="{ 'toolbar-expanded': isToolbarExpanded }"
    >
      <!-- 移动端紧凑操作栏 -->
      <div class="toolbar-mobile-compact">
        <span class="text-sm text-moon/60">{{
          t('panelUi.characterCount', { count: characterSettings.length })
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
        <!-- 左侧：搜索栏 -->
        <div class="toolbar-search">
          <InputGroup class="ui-search search-input-group">
            <InputGroupAddon>
              <i class="pi pi-search text-base" />
            </InputGroupAddon>
            <InputText
              v-model="searchQuery"
              :placeholder="t('panelUi.characterSearch')"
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
        </div>

        <!-- 右侧：操作按钮 -->
        <div class="toolbar-actions">
          <Button
            :label="t('panelUi.export')"
            icon="pi pi-upload"
            size="small"
            class="p-button-outlined flex-shrink-0"
            :disabled="!canExportCharacters"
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
            :label="t('panelUi.addCharacter')"
            icon="pi pi-plus"
            size="small"
            class="p-button-primary flex-shrink-0"
            @click="openAddDialog"
          />
        </div>
      </div>
      <AppMessage
        severity="info"
        class="panel-message toolbar-expandable"
        :message="t('panelUi.characterAiHint')"
        :closable="false"
      />
    </div>

    <AppMessage
      v-if="hasNameConflicts"
      severity="warn"
      :message="t('books.nameConflict')"
      :closable="false"
      class="mx-6 mt-4"
    />

    <AppMessage
      v-if="hasAliasConflicts"
      severity="warn"
      :message="t('books.aliasConflict')"
      :closable="false"
      class="mx-6 mt-4"
    />

    <!-- 内容区域 -->
    <div class="flex-1 flex flex-col p-6 min-h-0">
      <!-- 角色列表 -->
      <DataView
        v-model:first="pageFirst"
        :value="characterSettings"
        data-key="id"
        layout="grid"
        :rows="pageSize"
        :paginator="hasMultiplePages"
        :rows-per-page-options="rowsPerPageOptions"
        paginator-template="FirstPageLink PrevPageLink PageLinks NextPageLink LastPageLink RowsPerPageDropdown"
        class="flex-1 flex flex-col min-h-0"
        @update:rows="onUpdateRows"
      >
        <template #empty>
          <div class="text-center py-12">
            <i class="pi pi-users text-4xl text-moon/50 mb-4" />
            <p class="text-moon/70">{{ emptyStateText }}</p>
            <Button
              v-if="!searchQuery"
              :label="t('panelUi.firstCharacter')"
              icon="pi pi-plus"
              class="p-button-primary mt-4"
              @click="openAddDialog"
            />
          </div>
        </template>

        <template #grid="slotProps">
          <div ref="panelGridRef" class="panel-grid">
            <SettingCard
              v-for="char in slotProps.items"
              :key="char.id"
              :title="char.name"
              :sex="char.sex"
              :description="char.description"
              :speaking-style="char.speakingStyle"
              :translations="char.translations"
              :aliases="char.aliases"
              @edit="openEditDialog(char)"
              @delete="handleDelete(char)"
            />
          </div>
        </template>
      </DataView>
    </div>

    <!-- 角色编辑对话框 -->
    <CharacterEditDialog
      :target-language="book?.targetLanguage ?? 'zh-CN'"
      v-model:visible="showDialog"
      :character="editDialogCharacter"
      :loading="isSaving"
      @save="handleSave"
    />

    <!-- 确认删除对话框 -->
    <EntityDeleteConfirmDialog
      v-model:visible="showDeleteConfirm"
      :name="deletingCharacter?.name ?? null"
      :loading="isDeleting"
      header-key="structureUi.confirmDeleteCharacter"
      question-key="structureUi.deleteCharacterQuestion"
      warning-key="structureUi.cannotUndo"
      @confirm="confirmDeleteCharacter"
    />

    <!-- 保留 ConfirmDialog 用于其他可能的确认操作 -->
    <ConfirmDialog group="character" />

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
<style scoped src="./panel-dataview.css"></style>

<style scoped>
.character-setting-panel {
  display: flex;
  flex-direction: column;
  height: 100%;
}
</style>
