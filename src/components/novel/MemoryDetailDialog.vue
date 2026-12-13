<script setup lang="ts">
import { useI18n } from 'vue-i18n';
import { resolveAppLocale } from 'src/models/locale';

import { computed, ref, shallowRef, watch, onUnmounted } from 'vue';
import { useConfirm } from 'primevue/useconfirm';
import { useToast } from 'primevue/usetoast';
import Button from 'primevue/button';
import InputText from 'primevue/inputtext';
import Textarea from 'primevue/textarea';
import ScrollPanel from 'primevue/scrollpanel';
import AdaptiveDialog from 'src/components/layout/AdaptiveDialog.vue';
import DialogFormField from 'src/components/dialogs/DialogFormField.vue';
import type { Memory } from 'src/models/memory';
import { EmbeddingQueue } from 'src/services/embedding-queue';
import { MemoryService } from 'src/services/memory-service';
import { getMemoryByIdFromDB, getMemoryEmbeddingStatus } from 'src/utils/memory-embedding-lookup';
import { formatRelativeTimeWithFallback } from 'src/utils/format';
import { useLocalEmbeddingEnabled } from 'src/composables/useLocalEmbeddingEnabled';
const { t, locale } = useI18n();

interface Props {
  visible: boolean;
  memory: Memory | null;
  bookId: string;
  initialEditMode?: boolean;
}

const props = defineProps<Props>();

const confirm = useConfirm();
const toast = useToast();

const emit = defineEmits<{
  'update:visible': [visible: boolean];
  save: [memoryId: string, summary: string, content: string];
  delete: [memory: Memory];
}>();

// 编辑状态
const isEditing = ref(false);
const editedSummary = ref('');
const editedContent = ref('');

const dialogHeader = computed(() => {
  if (isEditing.value) return t('memoryUi.editTitle');
  return t('memoryUi.detailTitle');
});

// 嵌入状态
const embeddingMemory = shallowRef(props.memory);
const embeddingStatus = computed(() => getMemoryEmbeddingStatus(embeddingMemory.value));

const embeddingStatusLabel = computed(() => {
  switch (embeddingStatus.value) {
    case 'ready':
      return t('memoryUi.ready');
    case 'stale':
      return t('memoryUi.stale');
    case 'pending':
    default:
      return t('memoryUi.pending');
  }
});

const embeddingDotClass = computed(() => {
  if (embeddingStatus.value === 'ready') return 'bg-emerald-400';
  if (embeddingStatus.value === 'stale') return 'bg-rose-400';
  return 'bg-amber-400';
});

// 嵌入未生效时入队也不会处理，按钮会一直转圈，不提供
const embeddingEnabled = useLocalEmbeddingEnabled();
const canManualEmbed = computed(() => embeddingEnabled.value && embeddingStatus.value !== 'ready');

// 格式化日期时间
function formatDateTime(timestamp: number): string {
  const date = new Date(timestamp);
  return date.toLocaleString(locale.value, {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  });
}

// 格式化相对时间（≥ 7 天回落到日期+时间格式）
function formatRelativeTime(timestamp: number): string {
  return formatRelativeTimeWithFallback(
    timestamp,
    () => formatDateTime(timestamp),
    undefined,
    resolveAppLocale(locale.value),
  );
}

// 处理关闭
function handleClose() {
  // 如果有未保存的更改，询问是否保存
  if (isEditing.value && hasUnsavedChanges.value) {
    confirm.require({
      get message() {
        return t('memoryUi.unsaved');
      },
      get header() {
        return t('memoryUi.confirm');
      },
      icon: 'pi pi-exclamation-triangle',
      get acceptLabel() {
        return t('memoryUi.save');
      },
      get rejectLabel() {
        return t('memoryUi.discard');
      },
      accept: () => {
        handleSave();
        emit('update:visible', false);
      },
      reject: () => {
        handleCancel();
        emit('update:visible', false);
      },
    });
    return;
  }
  emit('update:visible', false);
}

// 开始编辑
function startEditing() {
  if (props.memory) {
    editedSummary.value = props.memory.summary;
    editedContent.value = props.memory.content;
    isEditing.value = true;
  }
}

// 取消编辑
function handleCancel() {
  isEditing.value = false;
  if (props.memory) {
    editedSummary.value = props.memory.summary;
    editedContent.value = props.memory.content;
  }
}

// 是否有未保存的更改
const hasUnsavedChanges = computed(() => {
  if (!props.memory) return false;
  return (
    editedSummary.value !== props.memory.summary || editedContent.value !== props.memory.content
  );
});

// 保存编辑
function handleSave() {
  if (props.memory && hasUnsavedChanges.value) {
    emit('save', props.memory.id, editedSummary.value, editedContent.value);
  }
  isEditing.value = false;
}

// 处理删除
function handleDelete() {
  if (props.memory) {
    emit('delete', props.memory);
  }
}

const isEmbedding = ref(false);

function handleManualEmbed() {
  if (!props.memory) return;
  isEmbedding.value = true;
  EmbeddingQueue.enqueue(props.memory.id, props.memory.bookId, { force: true });
  toast.add({
    severity: 'info',
    summary: t('memoryUi.queued'),
    detail: t('memoryUi.queueHint'),
    life: 2000,
  });
}

// 复制内容到剪贴板
async function copyContent() {
  const contentToCopy = isEditing.value ? editedContent.value : props.memory?.content;
  if (!contentToCopy) return;

  try {
    await navigator.clipboard.writeText(contentToCopy);
    toast.add({
      severity: 'success',
      summary: t('memoryUi.copied'),
      detail: t('memoryUi.contentCopied'),
      life: 2000,
    });
  } catch (error) {
    console.error('复制失败:', error);
    toast.add({
      severity: 'error',
      summary: t('memoryUi.copyFailed'),
      detail: t('memoryUi.copyFailedDetail'),
      life: 3000,
    });
  }
}

// 监听对话框打开，重置编辑状态
watch(
  () => props.visible,
  (visible) => {
    if (visible) {
      isEditing.value = props.initialEditMode ?? false;
      isEmbedding.value = false;
      if (props.memory) {
        editedSummary.value = props.memory.summary;
        editedContent.value = props.memory.content;
      }
    }
  },
);

// 监听 memory prop 变化（保存后父组件更新 detailMemory 时触发）,
// 非编辑状态下同步最新内容到本地编辑字段
watch(
  () => props.memory,
  (newMemory) => {
    if (newMemory && props.visible && !isEditing.value) {
      editedSummary.value = newMemory.summary;
      editedContent.value = newMemory.content;
    }
  },
);

// 回读向量不更新访问时间，也不覆盖用户正在编辑的正文。
let embeddingRequest = 0;
watch(
  [() => props.visible, () => props.bookId, () => props.memory],
  () => {
    embeddingRequest++;
    embeddingMemory.value = props.memory;
    isEmbedding.value = false;
  },
  { flush: 'sync' },
);

const unsubscribeMemoryChange = MemoryService.addMemoryChangeListener(({ detail }) => {
  const memory = props.memory;
  if (!props.visible || !memory || detail.bookId !== props.bookId || detail.memoryId !== memory.id)
    return;
  if (
    detail.action !== 'embedding-updated' &&
    detail.action !== 'updated' &&
    detail.action !== 'imported'
  )
    return;
  const request = ++embeddingRequest;
  isEmbedding.value = false;
  void getMemoryByIdFromDB(memory.id).then((latest) => {
    if (request === embeddingRequest && latest?.bookId === props.bookId) {
      embeddingMemory.value = latest;
    }
  });
});

// 嵌入队列出错时也重置 loading 状态
const unsubscribeQueueError = EmbeddingQueue.addEventListener('error', () => {
  isEmbedding.value = false;
});

onUnmounted(() => {
  embeddingRequest++;
  unsubscribeMemoryChange();
  unsubscribeQueueError();
});
</script>

<template>
  <AdaptiveDialog
    :visible="visible"
    :header="dialogHeader"
    desktop-width="40rem"
    :eyebrow="t('memoryUi.memoryCategory')"
    dialog-class="memory-detail-dialog"
    @update:visible="handleClose"
  >
    <div v-if="memory" class="ef-form memory-detail-content">
      <!-- 摘要 -->
      <DialogFormField :label="t('memoryUi.summary')" :required="isEditing">
        <!-- 只读模式 -->
        <div v-if="!isEditing" class="ef-surface px-3.5 py-2.5">
          <p class="memory-detail-text text-sm text-moon-100/95 m-0 whitespace-pre-wrap">
            {{ memory.summary }}
          </p>
        </div>
        <!-- 编辑模式 -->
        <InputText
          v-else
          v-model="editedSummary"
          :placeholder="t('memoryUi.summaryPlaceholder')"
          class="w-full"
        />
      </DialogFormField>

      <!-- 内容 -->
      <DialogFormField
        :label="t('memoryUi.content')"
        :required="isEditing"
        :hint="isEditing ? t('memoryUi.retrievalHint') : ''"
      >
        <template #action>
          <Button
            icon="pi pi-copy"
            class="p-button-text"
            size="small"
            :label="t('memoryUi.copy')"
            @click="copyContent"
          />
        </template>
        <!-- 只读模式 -->
        <ScrollPanel v-if="!isEditing" class="w-full" style="max-height: 280px">
          <div class="ef-surface px-3.5 py-3">
            <pre
              class="memory-detail-text text-moon-100/85 m-0 whitespace-pre-wrap font-sans text-sm leading-relaxed"
              >{{ memory.content }}</pre
            >
          </div>
        </ScrollPanel>
        <!-- 编辑模式 -->
        <Textarea
          v-else
          v-model="editedContent"
          rows="8"
          :placeholder="t('memoryUi.detailContentPlaceholder')"
          class="w-full"
        />
      </DialogFormField>

      <!-- 元信息 -->
      <DialogFormField :label="t('memoryUi.metadata')">
        <div class="ef-surface p-3.5">
          <div class="grid grid-cols-1 sm:grid-cols-2 gap-x-4 gap-y-2.5 text-xs">
            <div class="flex min-w-0 items-center gap-2">
              <span class="shrink-0 text-moon-100/50">{{ t('memoryUi.createdAt') }}</span>
              <span class="min-w-0 text-moon-100/80">
                {{ formatDateTime(memory.createdAt) }}
              </span>
            </div>
            <div class="flex min-w-0 items-center gap-2">
              <span class="shrink-0 text-moon-100/50">{{ t('memoryUi.lastAccessed') }}</span>
              <span class="min-w-0 text-moon-100/80">
                {{ formatRelativeTime(memory.lastAccessedAt) }}
              </span>
            </div>
            <div class="flex min-w-0 items-center gap-2">
              <span class="shrink-0 text-moon-100/50">{{ t('bookUi.details.idLabel') }}</span>
              <span class="memory-detail-identifier min-w-0 text-moon-100/50 font-mono">
                {{ memory.id }}
              </span>
            </div>
            <div class="flex min-w-0 items-center gap-2">
              <span class="shrink-0 text-moon-100/50">{{ t('memoryUi.embeddingStatus') }}</span>
              <span class="inline-flex min-w-0 items-center gap-1.5 text-moon-100/80">
                <span class="w-1.5 h-1.5 rounded-full shrink-0" :class="embeddingDotClass" />
                <span>{{ embeddingStatusLabel }}</span>
              </span>
            </div>
            <div
              v-if="embeddingMemory?.embeddingModel"
              class="flex min-w-0 items-start gap-2 sm:col-span-2"
            >
              <span class="shrink-0 text-moon-100/50">{{ t('memoryUi.embeddingModel') }}</span>
              <span class="memory-detail-identifier min-w-0 text-moon-100/55 font-mono">
                {{ embeddingMemory.embeddingModel }}
              </span>
            </div>
          </div>
          <div v-if="canManualEmbed" class="mt-3 pt-3 border-t border-white/5">
            <Button
              icon="pi pi-refresh"
              :label="t('memoryUi.embedMemory')"
              class="p-button-outlined"
              size="small"
              :loading="isEmbedding"
              @click="handleManualEmbed"
            />
          </div>
        </div>
      </DialogFormField>
    </div>

    <template #footer>
      <div v-if="!isEditing" class="ef-footer ef-footer--split">
        <Button
          :label="t('memoryUi.delete')"
          icon="pi pi-trash"
          size="small"
          class="p-button-danger p-button-text"
          @click="handleDelete"
        />
        <div class="ef-footer-group">
          <Button
            :label="t('memoryUi.close')"
            icon="pi pi-times"
            size="small"
            class="p-button-text"
            @click="handleClose"
          />
          <Button
            :label="t('memoryUi.edit')"
            icon="pi pi-pencil"
            size="small"
            class="p-button-primary"
            @click="startEditing"
          />
        </div>
      </div>
      <div v-else class="ef-footer">
        <Button
          :label="t('memoryUi.cancel')"
          icon="pi pi-times"
          size="small"
          class="p-button-text"
          @click="handleCancel"
        />
        <Button
          :label="t('memoryUi.save')"
          icon="pi pi-check"
          size="small"
          class="p-button-primary"
          :disabled="!editedContent.trim()"
          @click="handleSave"
        />
      </div>
    </template>
  </AdaptiveDialog>
</template>

<style scoped src="../dialogs/entity-dialog.css"></style>

<style scoped>
.memory-detail-content {
  max-width: 100%;
  overflow-x: hidden;
}

.memory-detail-text {
  min-width: 0;
  max-width: 100%;
  overflow-wrap: anywhere;
}

.memory-detail-identifier {
  overflow-wrap: anywhere;
  word-break: break-word;
}

.memory-detail-dialog :deep(.p-dialog-content) {
  min-width: 0;
  overflow-x: hidden;
}

.memory-detail-dialog :deep(.p-scrollpanel-wrapper) {
  border-radius: 0.5rem;
}

.memory-detail-dialog :deep(.p-scrollpanel-content) {
  padding: 0;
}
</style>
