import { computed, onScopeDispose, ref, watch } from 'vue';
import { resolveActiveSyncProvider, type SyncProvider } from 'src/models/sync';
import { MemoryService } from 'src/services/memory-service';
import { useAIModelsStore } from 'src/stores/ai-models';
import { useBooksStore } from 'src/stores/books';
import { useCloudSyncStore } from 'src/stores/cloud-sync';
import { useCoverHistoryStore } from 'src/stores/cover-history';
import { useSettingsStore } from 'src/stores/settings';
import { useAutoSyncScheduleState } from 'src/composables/useAutoSync';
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
 * 按当前唯一激活的同步方式（`gist` 或 `cloud`）的 `lastSyncTime` 为基准，
 * 快速估算自上次同步以来发生变化的条目——用作 UI 提示，不替代底层权威 diff 判定。
 *
 * 统计范围：books / ai-models / covers / settings 的 lastEdited(addedAt)，
 * 以及 Memory 内容修改与 Gist SyncConfig 中的删除记录（deletedAt > lastSyncTime）。
 */
export function useSyncPendingChanges() {
  const settingsStore = useSettingsStore();
  const cloudStore = useCloudSyncStore();
  const booksStore = useBooksStore();
  const aiModelsStore = useAIModelsStore();
  const coverHistoryStore = useCoverHistoryStore();
  const t = (key: string, values?: Record<string, string | number>) =>
    translateText(settingsStore.uiLocale, `syncUi.pending.${key}` as MessageKey, values);

  const activeProvider = computed<SyncProvider>(() =>
    resolveActiveSyncProvider({
      configured: settingsStore.settings?.syncProvider,
      cloudEnabled: Boolean(cloudStore.account?.enabled),
      gistEnabled: Boolean(settingsStore.gistSync.enabled),
    }),
  );

  const lastSyncTime = computed(() => {
    if (activeProvider.value === 'cloud') {
      return cloudStore.isUnlocked ? (cloudStore.account?.lastSyncTime ?? 0) : 0;
    }
    if (activeProvider.value === 'gist') {
      return settingsStore.gistSync.lastSyncTime ?? 0;
    }
    return 0;
  });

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
    const ms = toMs(settingsStore.settings?.lastEdited);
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
    if (activeProvider.value !== 'gist') return [];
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

  return { activeProvider, pendingCount, hasPendingChanges, pendingItems };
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
  locked: 'pi pi-lock',
  pending: 'pi pi-clock',
  syncing: 'pi pi-spin pi-sync',
  changes: 'pi pi-cloud-upload',
  ok: 'pi pi-check-circle',
} as const;

/** 三端系统栏和同步面板共用状态判定与图标（统一跟随 N 选 1 当前激活同步方式）。 */
export function useSyncComputations() {
  const settingsStore = useSettingsStore();
  const cloudStore = useCloudSyncStore();
  const gistSync = computed(() => settingsStore.gistSync);
  const { activeProvider, pendingCount, hasPendingChanges, pendingItems } = useSyncPendingChanges();

  const isSyncing = computed(() => {
    if (activeProvider.value === 'cloud') return cloudStore.isSyncing;
    if (activeProvider.value === 'gist') return settingsStore.isSyncing;
    return false;
  });

  const { scheduledNextSyncTime, scheduledProvider } = useAutoSyncScheduleState();

  const nextSyncTime = computed(() => {
    if (activeProvider.value === 'cloud') {
      const acc = cloudStore.account;
      const interval = acc?.syncInterval ?? 0;
      if (!cloudStore.isUnlocked || !acc?.enabled || acc.storageWritePaused || interval <= 0) {
        return null;
      }
      if (scheduledProvider.value === 'cloud' && scheduledNextSyncTime.value !== null) {
        return scheduledNextSyncTime.value;
      }
      return acc.lastSyncTime ? acc.lastSyncTime + interval : null;
    }
    if (activeProvider.value === 'gist') {
      if (!gistSync.value.enabled || gistSync.value.syncInterval <= 0) {
        return null;
      }
      if (scheduledProvider.value === 'gist' && scheduledNextSyncTime.value !== null) {
        return scheduledNextSyncTime.value;
      }
      return gistSync.value.lastSyncTime
        ? gistSync.value.lastSyncTime + gistSync.value.syncInterval
        : null;
    }
    return null;
  });

  const syncState = computed<keyof typeof SYNC_ICONS>(() => {
    if (activeProvider.value === 'none') return 'idle';
    if (activeProvider.value === 'cloud') {
      if (!cloudStore.isLoggedIn) return 'idle';
      if (!cloudStore.isUnlocked) return 'locked';
      if (cloudStore.isSyncing) return 'syncing';
      if (hasPendingChanges.value) return 'changes';
      return (cloudStore.account?.lastSyncTime ?? 0) > 0 ? 'ok' : 'pending';
    }
    if (!gistSync.value.enabled) return 'idle';
    if (settingsStore.isSyncing) return 'syncing';
    if (hasPendingChanges.value) return 'changes';
    return (gistSync.value.lastSyncTime ?? 0) > 0 ? 'ok' : 'pending';
  });

  const syncIcon = computed(() => SYNC_ICONS[syncState.value]);
  return {
    activeProvider,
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
      case 'locked':
        return { icon, color: colors.pending, label: t('locked') };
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
