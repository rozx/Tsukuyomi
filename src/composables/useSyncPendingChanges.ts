import { computed, onScopeDispose, ref, watch } from 'vue';
import { MemoryService } from 'src/services/memory-service';
import { useAIModelsStore } from 'src/stores/ai-models';
import { useBooksStore } from 'src/stores/books';
import { useCoverHistoryStore } from 'src/stores/cover-history';
import { useSettingsStore } from 'src/stores/settings';
import type { MessageKey } from 'src/i18n/types';
import { translateText } from 'src/i18n/translate';
import { memoryModifiedAt } from 'src/utils/memory-timestamps';

/**
 * 一条待同步变更（UI 展示用，非权威）。
 * - kind: 条目类型
 * - action: 发生的操作语义（edited / added / deleted）
 * - label: 人类可读的标题（书名、模型名等）
 */
export interface PendingChangeItem {
  kind: 'book' | 'ai-model' | 'cover' | 'settings' | 'memory';
  action: 'edited' | 'added' | 'deleted';
  label: string;
  changedAt: number;
}

/**
 * 顶部状态栏的"待同步变更数"指示器。
 *
 * 以 `gistSync.lastSyncTime` 为基准，快速估算自上次同步以来发生变化的条目——
 * 用作 UI 提示，不替代 `useSyncExecutor` 内部基于 manifest 哈希的权威判定。
 *
 * 统计范围：books / ai-models / covers / settings 的 lastEdited(addedAt)，
 * 以及 Memory 内容修改与 SyncConfig 中的删除记录（deletedAt > lastSyncTime）。
 */
export function useSyncPendingChanges() {
  const settingsStore = useSettingsStore();
  const booksStore = useBooksStore();
  const aiModelsStore = useAIModelsStore();
  const coverHistoryStore = useCoverHistoryStore();
  const t = (key: string, values?: Record<string, string | number>) =>
    translateText(settingsStore.uiLocale, `syncUi.pending.${key}` as MessageKey, values);

  const lastSyncTime = computed(() => settingsStore.gistSync.lastSyncTime ?? 0);

  const toMs = (value: Date | number | string | undefined | null): number => {
    if (value == null) return 0;
    if (value instanceof Date) return value.getTime();
    if (typeof value === 'number') return value;
    const parsed = new Date(value).getTime();
    return Number.isFinite(parsed) ? parsed : 0;
  };

  const memoryPendingItems = ref<PendingChangeItem[]>([]);
  let memoryRefreshToken = 0;

  const formatMemoryLabel = (summary: string | undefined, content: string | undefined): string => {
    const normalizedSummary = summary?.trim();
    if (normalizedSummary) return normalizedSummary;
    const normalizedContent = content?.trim() ?? '';
    return normalizedContent ? normalizedContent.slice(0, 24) : t('memory');
  };

  const collectEditedBooks = (baseline: number): PendingChangeItem[] => {
    const items: PendingChangeItem[] = [];
    for (const book of booksStore.books) {
      const ms = toMs(book.lastEdited);
      if (ms <= baseline) continue;
      const createdMs = toMs(book.createdAt);
      items.push({
        kind: 'book',
        action: createdMs > baseline ? 'added' : 'edited',
        label: book.title || t('untitledBook'),
        changedAt: ms,
      });
    }
    return items;
  };

  const collectEditedAiModels = (baseline: number): PendingChangeItem[] => {
    const items: PendingChangeItem[] = [];
    for (const model of aiModelsStore.models) {
      const ms = toMs(model.lastEdited);
      if (ms <= baseline) continue;
      items.push({
        kind: 'ai-model',
        action: 'edited',
        label: model.name || model.model || t('aiModel'),
        changedAt: ms,
      });
    }
    return items;
  };

  const collectAddedCovers = (baseline: number): PendingChangeItem[] => {
    const items: PendingChangeItem[] = [];
    for (const cover of coverHistoryStore.covers) {
      const ms = toMs(cover.addedAt);
      if (ms <= baseline) continue;
      items.push({
        kind: 'cover',
        action: 'added',
        label: cover.url?.split('/').pop() || t('cover'),
        changedAt: ms,
      });
    }
    return items;
  };

  const collectSettingsChange = (baseline: number): PendingChangeItem[] => {
    const ms = toMs(settingsStore.settings.lastEdited);
    if (ms <= baseline) return [];
    return [{ kind: 'settings', action: 'edited', label: t('appSettings'), changedAt: ms }];
  };

  const refreshMemoryPendingItems = async (): Promise<void> => {
    const baseline = lastSyncTime.value;
    const currentToken = ++memoryRefreshToken;

    if (!baseline) {
      memoryPendingItems.value = [];
      return;
    }

    const bookIds = booksStore.books.map((book) => book.id).filter((id) => !!id);
    if (bookIds.length === 0) {
      memoryPendingItems.value = [];
      return;
    }

    try {
      const memories = await MemoryService.getAllMemoriesForBooksFlat(bookIds);
      if (currentToken !== memoryRefreshToken) return;

      memoryPendingItems.value = memories
        .filter((memory) => memoryModifiedAt(memory) > baseline)
        .map((memory) => ({
          kind: 'memory' as const,
          action: memory.createdAt > baseline ? ('added' as const) : ('edited' as const),
          label: formatMemoryLabel(memory.summary, memory.content),
          changedAt: memoryModifiedAt(memory),
        }));
    } catch (error) {
      if (currentToken !== memoryRefreshToken) return;
      console.warn('[useSyncPendingChanges] 读取记忆变更失败:', error);
      memoryPendingItems.value = [];
    }
  };

  watch(
    () => ({
      baseline: lastSyncTime.value,
      bookIds: booksStore.books.map((book) => book.id).join('|'),
    }),
    () => {
      void refreshMemoryPendingItems();
    },
    { immediate: true },
  );

  const unsubscribeMemoryChange = MemoryService.addMemoryChangeListener((event) => {
    if (event.detail?.action === 'embedding-updated' || event.detail?.action === 'accessed') return;
    void refreshMemoryPendingItems();
  });
  onScopeDispose(unsubscribeMemoryChange);

  const collectDeletions = (baseline: number): PendingChangeItem[] => {
    const gistSync = settingsStore.gistSync;
    const items: PendingChangeItem[] = [];
    const pushDeletions = (
      records: Array<{ deletedAt: number; id?: string; url?: string }> | undefined,
      kind: PendingChangeItem['kind'],
      labelFn: (r: { id?: string; url?: string }) => string,
    ) => {
      if (!records) return;
      for (const r of records) {
        if (r.deletedAt > baseline) {
          items.push({ kind, action: 'deleted', label: labelFn(r), changedAt: r.deletedAt });
        }
      }
    };
    pushDeletions(gistSync.deletedNovelIds, 'book', (r) =>
      t('deletedBook', { id: r.id ?? '' }).trim(),
    );
    pushDeletions(gistSync.deletedModelIds, 'ai-model', (r) =>
      t('deletedModel', { id: r.id ?? '' }).trim(),
    );
    pushDeletions(gistSync.deletedCoverIds, 'cover', (r) =>
      t('deletedCover', { id: r.id ?? '' }).trim(),
    );
    pushDeletions(gistSync.deletedMemoryIds, 'memory', (r) =>
      t('deletedMemory', { id: r.id ?? '' }).trim(),
    );
    return items;
  };

  const pendingItems = computed<PendingChangeItem[]>(() => {
    const baseline = lastSyncTime.value;
    if (!baseline) return [];

    return [
      ...collectEditedBooks(baseline),
      ...collectEditedAiModels(baseline),
      ...collectAddedCovers(baseline),
      ...collectSettingsChange(baseline),
      ...memoryPendingItems.value,
      ...collectDeletions(baseline),
    ].sort((a, b) => b.changedAt - a.changedAt);
  });

  const pendingCount = computed(() => pendingItems.value.length);
  const hasPendingChanges = computed(() => pendingCount.value > 0);

  return { pendingCount, hasPendingChanges, pendingItems };
}

export interface SyncStatusDescriptor {
  icon: string;
  color: string;
  label: string;
}

export interface SyncStatusColors {
  disabled: string;
  syncing: string;
  pending: string;
  synced: string;
  unsynced: string;
}

const SYNC_ICONS = {
  idle: 'pi pi-cloud',
  pending: 'pi pi-clock',
  syncing: 'pi pi-spin pi-sync',
  changes: 'pi pi-cloud-upload',
  ok: 'pi pi-check-circle',
} as const;

/** 三端系统栏和同步面板共用状态判定与图标。 */
export function useSyncComputations() {
  const settingsStore = useSettingsStore();
  const gistSync = computed(() => settingsStore.gistSync);
  const isSyncing = computed(() => settingsStore.isSyncing);
  const { pendingCount, hasPendingChanges, pendingItems } = useSyncPendingChanges();

  const nextSyncTime = computed(() => {
    if (
      !gistSync.value.enabled ||
      !gistSync.value.lastSyncTime ||
      gistSync.value.syncInterval <= 0
    ) {
      return null;
    }
    return gistSync.value.lastSyncTime + gistSync.value.syncInterval;
  });

  const syncState = computed<keyof typeof SYNC_ICONS>(() => {
    if (!gistSync.value.enabled) return 'idle';
    if (isSyncing.value) return 'syncing';
    if (hasPendingChanges.value) return 'changes';
    return (gistSync.value.lastSyncTime ?? 0) > 0 ? 'ok' : 'pending';
  });
  const syncIcon = computed(() => SYNC_ICONS[syncState.value]);
  return {
    gistSync,
    isSyncing,
    pendingCount,
    hasPendingChanges,
    pendingItems,
    nextSyncTime,
    syncState,
    syncIcon,
  };
}

/**
 * 状态栏共享的「同步状态指示器 + 下次同步时间戳」计算。
 *
 * AppHeader 和 SyncStatusBody 在视觉风格上颜色不同，因此把 color 作为入参注入；
 * 图标、文案、状态判定逻辑完全一致，集中在这里维护。
 */
export function useSyncStatusDisplay(colors: SyncStatusColors) {
  const core = useSyncComputations();
  const settingsStore = useSettingsStore();
  const t = (key: string, values?: Record<string, string | number>) =>
    translateText(settingsStore.uiLocale, `syncUi.pending.${key}` as MessageKey, values);
  const syncStatus = computed<SyncStatusDescriptor>(() => {
    const icon = core.syncIcon.value;
    switch (core.syncState.value) {
      case 'idle':
        return { icon, color: colors.disabled, label: t('disabled') };
      case 'pending':
        return { icon, color: colors.unsynced, label: t('unsynced') };
      case 'syncing':
        return { icon, color: colors.syncing, label: t('syncing') };
      case 'changes':
        return {
          icon,
          color: colors.pending,
          label: t('changes', { count: core.pendingCount.value }),
        };
      case 'ok':
        return { icon, color: colors.synced, label: t('synced') };
    }
  });

  return { ...core, syncStatus };
}
