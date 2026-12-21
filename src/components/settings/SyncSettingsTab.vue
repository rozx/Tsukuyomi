<script setup lang="ts">
import { ref, computed, watch, onMounted } from 'vue';
import Button from 'primevue/button';
import InputText from 'primevue/inputtext';
import Password from 'primevue/password';
import InputNumber from 'primevue/inputnumber';
import { useConfirm } from 'primevue/useconfirm';
import ConfirmDialog from 'primevue/confirmdialog';
import { useToastWithHistory } from 'src/composables/useToastHistory';
import { useBooksStore } from 'src/stores/books';
import { useCloudSyncStore } from 'src/stores/cloud-sync';
import { useSettingsStore } from 'src/stores/settings';
import { GistSyncService } from 'src/services/gist-sync-service';
import { SyncDataService, type RestorableItem } from 'src/services/sync-data-service';
import type { SyncConfig, SyncProvider } from 'src/models/sync';
import { useAutoSync } from 'src/composables/useAutoSync';
import { confirmProviderSwitchWithIncomplete } from 'src/composables/useCloudIncompletePrompt';
import { useSyncProvider } from 'src/composables/useSyncProvider';
import { useGistSync } from 'src/composables/useGistUploadWithConflictCheck';
import { useForceSync } from 'src/composables/useForceSync';
import ForceSyncToggle from 'src/components/sync/ForceSyncToggle.vue';
import RestoreDeletedItemsDialog from 'src/components/dialogs/RestoreDeletedItemsDialog.vue';
import SyncRevisionCard from 'src/components/settings/SyncRevisionCard.vue';
import SyncCleanupPanel from 'src/components/settings/SyncCleanupPanel.vue';
import CloudSyncPanel from 'src/components/settings/CloudSyncPanel.vue';
import SettingsPanel from 'src/components/settings/form/SettingsPanel.vue';
import SettingsSection from 'src/components/settings/form/SettingsSection.vue';
import SettingsField from 'src/components/settings/form/SettingsField.vue';
import SettingsNote from 'src/components/settings/form/SettingsNote.vue';
import SettingsToggleRow from 'src/components/settings/form/SettingsToggleRow.vue';
import { isRevisionRestoreBlocked } from 'src/utils/sync-revision-guards';
import co from 'co';
import { useI18n } from 'vue-i18n';
import { resolveAppLocale } from 'src/models/locale';
import { formatCloudError } from 'src/services/cloud/cloud-error-format';
import { localizedErrorMessage } from 'src/utils/localized-error';

const { t, locale } = useI18n();

const props = defineProps<{
  visible: boolean;
}>();

const booksStore = useBooksStore();
const settingsStore = useSettingsStore();
const cloudStore = useCloudSyncStore();
const toast = useToastWithHistory();
const confirm = useConfirm();
const { stopAutoSync, setupAutoSync } = useAutoSync();
const { activeProvider, isSyncBusy, selectProvider } = useSyncProvider();
const isInspectingSwitch = ref(false);
const isClearingIncomplete = ref(false);
const providerSwitchDisabled = computed(() => isSyncBusy.value || isInspectingSwitch.value);
const showStaleIncompleteBanner = computed(
  () => activeProvider.value !== 'cloud' && cloudStore.incompleteBookCount > 0,
);

onMounted(() => {
  void cloudStore.initialize();
  void cloudStore.refreshIncompleteBookCount();
});

const providerOptions = computed(() => [
  {
    id: 'none' as const,
    icon: 'pi pi-ban',
    title: t('syncUi.provider.noneTitle'),
    description: t('syncUi.provider.noneDesc'),
    badge: undefined as string | undefined,
  },
  {
    id: 'cloud' as const,
    icon: 'pi pi-shield',
    title: t('syncUi.provider.cloudTitle'),
    description: t('syncUi.provider.cloudDesc'),
    badge: t('syncUi.provider.cloudBadge'),
  },
  {
    id: 'gist' as const,
    icon: 'pi pi-github',
    title: t('syncUi.provider.gistTitle'),
    description: t('syncUi.provider.gistDesc'),
    badge: undefined as string | undefined,
  },
]);

// Gist 同步相关
const gistSyncService = new GistSyncService(() => settingsStore.uiLocale);
const gistUsername = ref('');
const gistToken = ref('');
const gistEnabled = computed(() => activeProvider.value === 'gist');
const gistId = ref('');
const gistSyncing = computed({
  get: () => settingsStore.isSyncing,
  set: (value: boolean) => settingsStore.setSyncing(value),
});
const gistValidating = ref(false);
const gistLastSyncTime = ref<number | undefined>(undefined);
const autoSyncEnabled = ref(false);
const syncIntervalMinutes = ref(5);

// 修订历史相关
const revisions = ref<
  Array<{
    version: string;
    committedAt: string;
    snapshotBookIds?: string[];
    changeStatus: {
      total: number;
      additions: number;
      deletions: number;
    };
    files?: Array<{
      filename: string;
      status: 'added' | 'removed' | 'modified' | 'renamed';
      size?: number;
      sizeDiff?: number;
      additions?: number;
      deletions?: number;
      changes?: number;
    }>;
  }>
>([]);
const loadingRevisions = ref(false);
const revertingVersion = ref<string | null>(null);
const expandedRevisions = ref<Set<string>>(new Set());
const loadingRevisionDetails = ref<Set<string>>(new Set());
const isRestoringRevision = computed(() => settingsStore.isRestoringSyncSnapshot);

// 同步相关 - 使用 composable
const { sync: syncComposable, restoreDeletedItems: restoreDeletedItemsComposable } = useGistSync();
const { confirmAndForceSync } = useForceSync();

// 强制推送模式状态
const forceMode = computed(() => settingsStore.forceSyncMode.active);

// 触发强制推送：使用当前表单的配置作为 config 覆盖
const triggerForceSync = () => {
  if (isRestoringRevision.value) {
    return;
  }

  const baseConfig = settingsStore.gistSync;
  const currentConfig: SyncConfig = {
    ...baseConfig,
    enabled: true,
    syncParams: {
      ...baseConfig.syncParams,
      username: gistUsername.value,
      ...(gistId.value ? { gistId: gistId.value } : {}),
    },
    secret: gistToken.value,
  };
  void confirmAndForceSync({ config: currentConfig });
};

// 恢复对话框状态
const showRestoreDialog = ref(false);
const restorableItems = ref<RestorableItem[]>([]);

const resetDeletedItemsRestoreDialog = () => {
  showRestoreDialog.value = false;
  restorableItems.value = [];
};

watch(isRestoringRevision, (restoring) => {
  if (restoring) {
    resetDeletedItemsRestoreDialog();
  }
});

const isRevisionActionLocked = computed(() => gistSyncing.value || isRestoringRevision.value);

// 以下 computed 把模板里重复的 || / && / ?: 表达式收进脚本侧，降低模板圈复杂度
const gistInputDisabled = computed(() => !gistEnabled.value || isRevisionActionLocked.value);
const syncActionDisabled = computed(
  () => !gistEnabled.value || gistSyncing.value || isRestoringRevision.value,
);
const validateTokenDisabled = computed(
  () => !gistEnabled.value || gistValidating.value || isRestoringRevision.value,
);
const loadRevisionsBtnDisabled = computed(
  () => loadingRevisions.value || isRevisionActionLocked.value,
);
const hasRevisionHistory = computed(() => gistEnabled.value && !!gistId.value);
const hasNoRevisions = computed(() => revisions.value.length === 0 && !loadingRevisions.value);
const deleteGistDisabled = computed(
  () => !gistEnabled.value || gistSyncing.value || isRestoringRevision.value || !gistId.value,
);
const syncButtonLabel = computed(() =>
  forceMode.value ? t('syncUi.settings.forcePushLabel') : t('syncUi.settings.sync'),
);
const syncButtonSeverity = computed(() => (forceMode.value ? 'danger' : 'primary'));
const lastSyncLabel = computed(() =>
  gistLastSyncTime.value
    ? t('syncUi.settings.lastSync', {
        time: new Date(gistLastSyncTime.value).toLocaleString(locale.value),
      })
    : undefined,
);
const handleSyncClick = () => {
  if (forceMode.value) {
    triggerForceSync();
  } else {
    syncToGist();
  }
};

const isRevisionRestoreDisabled = (version: string): boolean =>
  isRevisionRestoreBlocked({
    gistId: gistId.value,
    gistEnabled: gistEnabled.value,
    isSyncing: gistSyncing.value,
    isRestoringRevision: isRestoringRevision.value,
    revertingVersion: revertingVersion.value,
    version,
  });

// 同一批次（2 分钟内）的修订合并显示，每批只保留列表中第一条（即最新一条）
const REVISION_BATCH_WINDOW_MS = 120000;

const shouldStartNewBatch = <T extends { committedAt: string }>(lastRev: T, rev: T): boolean => {
  const timeDiff = new Date(lastRev.committedAt).getTime() - new Date(rev.committedAt).getTime();
  return Math.abs(timeDiff) > REVISION_BATCH_WINDOW_MS;
};

const finalizeBatch = <T,>(combined: T[], batch: T[]): void => {
  const first = batch[0];
  if (batch.length > 0 && first) {
    combined.push(first);
  }
};

const combineNearbyRevisions = <T extends { committedAt: string }>(revs: T[]): T[] => {
  const combined: T[] = [];
  let currentBatch: T[] = [];

  for (let index = 0; index < revs.length; index++) {
    const rev = revs[index]!;
    const lastRev = currentBatch[currentBatch.length - 1];

    if (
      currentBatch.length === 0 ||
      (lastRev !== undefined && !shouldStartNewBatch(lastRev, rev))
    ) {
      currentBatch.push(rev);
    } else if (lastRev !== undefined) {
      // 当前批次结束，取最新一条（列表第一条）写入合并结果
      finalizeBatch(combined, currentBatch);
      currentBatch = [rev];
    }

    // 最后一条修订：把收尾批次写入合并结果
    if (index === revs.length - 1) {
      finalizeBatch(combined, currentBatch);
    }
  }

  return combined;
};

// 修订文件状态枚举
type RevisionFileStatus = 'added' | 'removed' | 'modified' | 'renamed';
type RevisionFileEntry = { filename: string; status?: RevisionFileStatus; size?: number };
type BuiltRevisionFile = {
  filename: string;
  status: RevisionFileStatus;
  size: number;
  sizeDiff?: number;
};

// 用当前表单值构造用于调用 Gist API 的同步配置（loadRevisions / loadRevisionDetails 共用）
const buildGistFetchConfig = (): SyncConfig => {
  const baseConfig = settingsStore.gistSync;
  return {
    ...baseConfig,
    enabled: true,
    syncParams: {
      ...baseConfig.syncParams,
      username: gistUsername.value,
      gistId: gistId.value,
    },
    secret: gistToken.value,
  };
};
const cleanupConfig = computed(buildGistFetchConfig);

const handleCleanupCompleted = async () => {
  expandedRevisions.value.clear();
  await loadRevisions();
};

// 加载修订历史的门禁条件
const canLoadRevisions = (): boolean =>
  !gistId.value || !gistEnabled.value || gistSyncing.value || isRestoringRevision.value;

// 加载修订历史
const loadRevisions = async () => {
  if (canLoadRevisions()) {
    return;
  }

  loadingRevisions.value = true;
  try {
    const result = await gistSyncService.getGistRevisions(buildGistFetchConfig());
    if (result.success && result.revisions) {
      revisions.value = combineNearbyRevisions(result.revisions);
    } else {
      toast.add({
        severity: 'warn',
        summary: t('syncUi.settings.loadFailed'),
        detail: result.error || t('syncUi.settings.loadRevisionsFailed'),
        life: 3000,
      });
    }
  } catch (error) {
    toast.add({
      severity: 'error',
      summary: t('syncUi.settings.loadFailed'),
      detail: localizedErrorMessage(
        error,
        settingsStore.uiLocale,
        'syncUi.settings.loadRevisionsError',
      ),
      life: 3000,
    });
  } finally {
    loadingRevisions.value = false;
  }
};

// 切换修订版本展开/折叠
const toggleRevision = async (version: string) => {
  if (expandedRevisions.value.has(version)) {
    // 折叠：移除展开状态
    expandedRevisions.value.delete(version);
  } else {
    // 展开：添加展开状态并加载详细信息
    expandedRevisions.value.add(version);

    // 总是重新加载详情，以确保显示该修订版本的所有文件
    await loadRevisionDetails(version);
  }
};

// 拉取上一版文件 size 映射，用于计算 sizeDiff / added 状态；无上一版或拉取失败返回 null
const buildPreviousFilesMap = async (
  config: SyncConfig,
  previousRevision: { version: string } | undefined,
): Promise<Map<string, { size?: number }> | null> => {
  if (!previousRevision) return null;
  const previousRevisionResponse = await gistSyncService.getGistRevision(
    config,
    previousRevision.version,
  );
  if (!previousRevisionResponse.success || !previousRevisionResponse.data) return null;

  const map = new Map<string, { size?: number }>();
  for (const [filename, file] of Object.entries(previousRevisionResponse.data.files || {})) {
    if (file?.size !== undefined) {
      map.set(filename, { size: file.size });
    } else {
      map.set(filename, {});
    }
  }
  return map;
};

// 判定单个文件相对上一版的变更状态（优先沿用 getGistRevisions 已提供的状态）
const resolveRevisionFileStatus = (
  existingFile: RevisionFileEntry | undefined,
  previousFilesMap: Map<string, { size?: number }> | null,
  previousFile: { size?: number } | undefined,
): RevisionFileStatus => {
  if (existingFile?.status) return existingFile.status;
  if (!previousFilesMap) return 'added'; // 第一个版本，所有文件都是新增
  if (!previousFile) return 'added'; // 上一版不存在 → 新文件
  return 'modified';
};

// 计算单个文件相对上一版的大小差异
const resolveRevisionSizeDiff = (
  currentSize: number,
  previousFilesMap: Map<string, { size?: number }> | null,
  previousFile: { size?: number } | undefined,
): number | undefined => {
  if (!previousFilesMap) return undefined; // 第一个版本，无上一版
  if (!previousFile) return currentSize; // 新文件
  if (previousFile.size !== undefined) return currentSize - previousFile.size;
  return undefined;
};

// 收集本次修订中被删除的文件名：getGistRevisions 已标记 removed 的条目，
// 以及只存在于上一版快照、当前快照已不存在的文件（展开详情后 currentFilesMap 拿不到它们）
const collectRemovedFilenames = (
  currentFilesMap: Record<string, { size?: number }>,
  existingFilesMap: Map<string, RevisionFileEntry>,
  previousFilesMap: Map<string, { size?: number }> | null,
): Set<string> => {
  const removed = new Set<string>();
  for (const [filename, entry] of existingFilesMap) {
    if (entry.status === 'removed') {
      removed.add(filename);
    }
  }
  if (previousFilesMap) {
    for (const filename of previousFilesMap.keys()) {
      if (!(filename in currentFilesMap)) {
        removed.add(filename);
      }
    }
  }
  return removed;
};

// 构造单个被删除文件的明细条目：size 取上一版快照或已有 removed 条目记录的值
const buildRemovedFileEntry = (
  filename: string,
  existingFilesMap: Map<string, RevisionFileEntry>,
  previousFilesMap: Map<string, { size?: number }> | null,
): BuiltRevisionFile => {
  const previousSize = previousFilesMap?.get(filename)?.size;
  const existingSize = existingFilesMap.get(filename)?.size;
  return {
    filename,
    status: 'removed',
    size: previousSize ?? existingSize ?? 0,
  };
};

// 汇总单次修订的文件列表：当前快照文件 + 已删除文件（已有 removed 条目或上一版独有文件）的并集
const buildRevisionFiles = (
  currentFilesMap: Record<string, { size?: number }>,
  existingRevision: { files?: RevisionFileEntry[] } | undefined,
  previousFilesMap: Map<string, { size?: number }> | null,
): BuiltRevisionFile[] => {
  const existingFiles = existingRevision?.files ?? [];
  const existingFilesMap = new Map(existingFiles.map((f) => [f.filename, f] as const));

  const currentFiles = Object.keys(currentFilesMap).map((filename) => {
    const file = currentFilesMap[filename];
    const currentSize = file?.size || 0;
    const previousFile = previousFilesMap?.get(filename);

    const status = resolveRevisionFileStatus(
      existingFilesMap.get(filename),
      previousFilesMap,
      previousFile,
    );
    const sizeDiff = resolveRevisionSizeDiff(currentSize, previousFilesMap, previousFile);

    return {
      filename,
      status,
      size: currentSize,
      ...(sizeDiff !== undefined ? { sizeDiff } : {}),
    };
  });

  // 补回被删除的文件，避免展开详情时丢失它们
  const removedFilenames = collectRemovedFilenames(
    currentFilesMap,
    existingFilesMap,
    previousFilesMap,
  );
  const removedFiles = Array.from(removedFilenames).map((filename) =>
    buildRemovedFileEntry(filename, existingFilesMap, previousFilesMap),
  );

  return [...currentFiles, ...removedFiles];
};

// 拉取并汇总单个修订版本的文件列表（不含 try/catch 与 loading 状态）
const processRevisionDetails = async (version: string, config: SyncConfig): Promise<void> => {
  const revisionIndex = revisions.value.findIndex((r) => r.version === version);
  if (revisionIndex === -1) {
    return;
  }

  const revisionResponse = await gistSyncService.getGistRevision(config, version);
  if (!revisionResponse.success || !revisionResponse.data) {
    return;
  }

  const currentFilesMap = revisionResponse.data.files || {};
  const previousRevision = revisions.value[revisionIndex + 1];
  const previousFilesMap = await buildPreviousFilesMap(config, previousRevision);

  const existingRevision = revisions.value[revisionIndex];
  const files = buildRevisionFiles(currentFilesMap, existingRevision, previousFilesMap);

  // 保留所有原有属性，只更新 files
  if (existingRevision) {
    revisions.value[revisionIndex] = {
      version: existingRevision.version,
      committedAt: existingRevision.committedAt,
      changeStatus: existingRevision.changeStatus,
      ...(revisionResponse.data.snapshotBookIds !== undefined
        ? { snapshotBookIds: revisionResponse.data.snapshotBookIds }
        : {}),
      files,
    };
  }
};

// 加载单个修订版本的详细信息
const loadRevisionDetails = async (version: string) => {
  if (!gistId.value || !gistEnabled.value || loadingRevisionDetails.value.has(version)) {
    return;
  }

  loadingRevisionDetails.value.add(version);
  try {
    await processRevisionDetails(version, buildGistFetchConfig());
  } catch (error) {
    toast.add({
      severity: 'error',
      summary: t('syncUi.settings.loadFailed'),
      detail: localizedErrorMessage(
        error,
        settingsStore.uiLocale,
        'syncUi.settings.loadRevisionError',
      ),
      life: 3000,
    });
  } finally {
    loadingRevisionDetails.value.delete(version);
  }
};

// 把 syncInterval（毫秒）换算为分钟数；未启用自动同步时回退到默认 5 分钟
const resolveSyncIntervalMinutes = (interval: number): number =>
  interval > 0 ? Math.floor(interval / 60000) : 5;

// 把 store 中的 Gist 同步配置同步到表单 ref
const applyGistConfigToForm = (config: SyncConfig) => {
  gistUsername.value = config.syncParams.username ?? '';
  gistToken.value = config.secret ?? '';
  gistId.value = config.syncParams.gistId ?? '';
  gistLastSyncTime.value = config.lastSyncTime || undefined;
  // 自动同步：syncInterval > 0 视为已启用
  autoSyncEnabled.value = config.syncInterval > 0;
  syncIntervalMinutes.value = resolveSyncIntervalMinutes(config.syncInterval);
};

// 初始化同步配置
watch(
  () => props.visible,
  (isVisible) => {
    if (!isVisible) return;
    void cloudStore.initialize();
    void cloudStore.refreshIncompleteBookCount();
    applyGistConfigToForm(settingsStore.gistSync);
    // 加载修订历史
    if (gistId.value && gistEnabled.value) {
      void loadRevisions();
    }
  },
  { immediate: true },
);

const handleClearIncompleteMarkers = async () => {
  if (isClearingIncomplete.value) return;
  isClearingIncomplete.value = true;
  try {
    await cloudStore.clearIncompleteMarkers();
    toast.add({
      severity: 'success',
      summary: t('syncUi.cloud.actionSucceeded'),
      detail: t('syncUi.provider.clearIncompleteDone'),
      life: 3000,
    });
  } catch (error) {
    toast.add({
      severity: 'error',
      summary: t('syncUi.cloud.actionFailed'),
      detail: formatCloudError(error, resolveAppLocale(locale.value), 'general'),
      life: 5000,
    });
  } finally {
    isClearingIncomplete.value = false;
  }
};

const handleSelectProvider = async (next: SyncProvider) => {
  if (isSyncBusy.value || isInspectingSwitch.value) return;
  if (activeProvider.value === next && settingsStore.settings?.syncProvider === next) return;

  try {
    let promptedSwitchDialog = false;
    if (activeProvider.value === 'cloud' && cloudStore.isUnlocked && next !== 'cloud') {
      isInspectingSwitch.value = true;
      let summary;
      try {
        summary = await cloudStore.inspectUncachedCloudDataForSwitch(booksStore.books);
      } finally {
        isInspectingSwitch.value = false;
      }
      if (summary.bookCount > 0) {
        promptedSwitchDialog = true;
        const decision = await confirmProviderSwitchWithIncomplete(summary, async (onProgress) => {
          await cloudStore.hydrateAllCloudDataToLocal(booksStore.books, onProgress);
        });
        if (decision === 'cancel') return;
      }
    }

    const res = await selectProvider(next);
    if (!res.switched) return;
    if (next === 'gist') {
      applyGistConfigToForm(settingsStore.gistSync);
      if (gistId.value) {
        void loadRevisions();
      }
    }
    if (res.hadUncachedCloudData && !promptedSwitchDialog) {
      toast.add({
        severity: 'warn',
        summary: t('syncUi.provider.switchedSummary'),
        detail: t('syncUi.provider.cloudIncompleteWarning'),
        life: 7000,
      });
    }
  } catch (error) {
    console.error('[cloud-sync] provider switch failed:', error);
    toast.add({
      severity: 'error',
      summary: t('syncUi.cloud.actionFailed'),
      detail: formatCloudError(error, resolveAppLocale(locale.value), 'general'),
      life: 5000,
    });
  }
};

// 恢复到指定修订版本
const revertToRevision = (version: string, event?: Event) => {
  // 阻止事件冒泡，防止触发父元素的点击事件
  if (event) {
    event.stopPropagation();
    event.preventDefault();
  }

  if (isRevisionRestoreDisabled(version)) {
    return;
  }

  confirm.require({
    group: 'sync',
    message: t('syncUi.settings.restoreConfirm'),
    header: t('syncUi.settings.restoreHeader'),
    icon: 'pi pi-exclamation-triangle',
    rejectProps: {
      label: t('syncUi.settings.cancel'),
      severity: 'secondary',
    },
    acceptProps: {
      label: t('syncUi.settings.restore'),
      severity: 'danger',
    },
    accept: () => {
      if (isRevisionRestoreDisabled(version)) {
        return;
      }

      void co(function* () {
        resetDeletedItemsRestoreDialog();
        settingsStore.setRestoringSyncSnapshot(true);
        revertingVersion.value = version;
        try {
          const baseConfig = settingsStore.gistSync;
          const config: SyncConfig = {
            ...baseConfig,
            enabled: true,
            syncParams: {
              ...baseConfig.syncParams,
              username: gistUsername.value,
              gistId: gistId.value,
            },
            secret: gistToken.value,
          };

          const result = yield gistSyncService.downloadFromGistRevision(config, version);

          if (result.success && result.data) {
            // 完全覆盖：SyncDataService 内部会清空所有已同步数据、按快照写回，
            // 并清空删除记录。恢复模式下不弹出"恢复已删除项"对话框。
            yield SyncDataService.overwriteFromSnapshot(result.data);
            void cloudStore.refreshIncompleteBookCount();

            yield settingsStore.updateLastSyncTime();
            gistLastSyncTime.value = Date.now();
            // 重置自动同步定时器
            setupAutoSync();
            toast.add({
              severity: 'success',
              summary: t('syncUi.settings.restoreSucceeded'),
              detail: t('syncUi.settings.restoredRevision'),
              life: 3000,
            });
          } else {
            toast.add({
              severity: 'error',
              summary: t('syncUi.settings.restoreFailed'),
              detail: result.error || t('syncUi.settings.restoreRevisionError'),
              life: 5000,
            });
          }
        } catch (error) {
          toast.add({
            severity: 'error',
            summary: t('syncUi.settings.restoreFailed'),
            detail: localizedErrorMessage(
              error,
              settingsStore.uiLocale,
              'syncUi.settings.restoreUnknown',
            ),
            life: 5000,
          });
        } finally {
          settingsStore.setRestoringSyncSnapshot(false);
          revertingVersion.value = null;
        }
      });
    },
  });
};

// 保存 Gist 配置
const saveGistConfig = (shouldRestartAutoSync = false) => {
  if (isRestoringRevision.value) {
    return;
  }

  void co(function* () {
    try {
      yield settingsStore.setGistSyncCredentials(gistUsername.value, gistToken.value);
      if (gistId.value) {
        yield settingsStore.setGistId(gistId.value);
      }
      yield settingsStore.setGistSyncEnabled(gistEnabled.value);
      // 保存自动同步设置（注意：这不会覆盖已设置的 lastSyncTime）
      yield settingsStore.setSyncInterval(
        autoSyncEnabled.value ? syncIntervalMinutes.value * 60000 : 0,
      );
    } catch (error) {
      console.error('[SyncSettingsTab] 保存 Gist 配置失败:', error);
    }
  });

  // 如果需要重新启动自动同步，延迟执行以确保配置已保存
  if (shouldRestartAutoSync) {
    // 使用 nextTick 确保状态更新完成后再重新启动
    window.setTimeout(() => {
      setupAutoSync();
    }, 150);
  }
};

// 处理自动同步启用/禁用
const handleAutoSyncEnabledChange = (value: boolean) => {
  if (isRestoringRevision.value) {
    return;
  }

  autoSyncEnabled.value = value;
  stopAutoSync(); // 立即停止自动同步
  if (value) {
    // 如果启用自动同步，先保存同步间隔
    void co(function* () {
      try {
        yield settingsStore.setSyncInterval(syncIntervalMinutes.value * 60000);
        // 然后重置最后同步时间为当前时间，使计时器从当前时间重新开始
        yield settingsStore.updateLastSyncTime();
      } catch (error) {
        console.error('[SyncSettingsTab] 更新自动同步设置失败:', error);
      }
    });
    // 重新启动自动同步
    window.setTimeout(() => {
      setupAutoSync();
    }, 100);
  } else {
    // 如果禁用自动同步，设置间隔为 0
    void settingsStore.setSyncInterval(0);
  }
};

// 处理同步间隔更改
const handleSyncIntervalChange = (value: number | null) => {
  if (isRestoringRevision.value) {
    return;
  }

  const newValue = Number(value) || 5;
  if (newValue !== syncIntervalMinutes.value) {
    syncIntervalMinutes.value = newValue;

    if (autoSyncEnabled.value) {
      // 先保存同步间隔
      void co(function* () {
        try {
          yield settingsStore.setSyncInterval(newValue * 60000);
          // 然后重置最后同步时间为当前时间，使计时器从当前时间重新开始
          yield settingsStore.updateLastSyncTime();
        } catch (error) {
          console.error('[SyncSettingsTab] 更新同步间隔失败:', error);
        }
      });
      // 重新启动自动同步（使用新的间隔和新的开始时间）
      window.setTimeout(() => {
        setupAutoSync();
      }, 100);
    } else {
      // 即使自动同步未启用，也保存值
      void settingsStore.setSyncInterval(0);
    }
  }
};

// 验证 GitHub token
const validateGistToken = async () => {
  if (isRestoringRevision.value) {
    return;
  }

  if (!gistUsername.value.trim() || !gistToken.value.trim()) {
    toast.add({
      severity: 'warn',
      summary: t('syncUi.settings.validateFailed'),
      detail: t('syncUi.settings.credentialsRequired'),
      life: 3000,
    });
    return;
  }

  gistValidating.value = true;
  try {
    const config = settingsStore.gistSync;
    const testConfig: SyncConfig = {
      ...config,
      enabled: true,
      syncParams: {
        ...config.syncParams,
        username: gistUsername.value,
      },
      secret: gistToken.value,
    };
    const result = await gistSyncService.validateToken(testConfig);

    if (result.valid) {
      saveGistConfig();
      toast.add({
        severity: 'success',
        summary: t('syncUi.settings.validateSucceeded'),
        detail: t('syncUi.settings.tokenValid'),
        life: 3000,
      });
    } else {
      toast.add({
        severity: 'error',
        summary: t('syncUi.settings.validateFailed'),
        detail: result.error || t('syncUi.settings.tokenInvalid'),
        life: 5000,
      });
    }
  } catch (error) {
    toast.add({
      severity: 'error',
      summary: t('syncUi.settings.validateFailed'),
      detail: localizedErrorMessage(
        error,
        settingsStore.uiLocale,
        'syncUi.settings.validateUnknown',
      ),
      life: 5000,
    });
  } finally {
    gistValidating.value = false;
  }
};

// 同步到 Gist（统一的双向同步操作）
const syncToGist = async () => {
  if (isRestoringRevision.value) {
    return;
  }

  if (!gistUsername.value.trim() || !gistToken.value.trim()) {
    toast.add({
      severity: 'warn',
      summary: t('syncUi.settings.syncFailed'),
      detail: t('syncUi.settings.configureCredentials'),
      life: 3000,
    });
    return;
  }

  const baseConfig = settingsStore.gistSync;
  const config: SyncConfig = {
    ...baseConfig,
    enabled: true,
    syncParams: {
      ...baseConfig.syncParams,
      username: gistUsername.value,
      ...(gistId.value ? { gistId: gistId.value } : {}),
    },
    secret: gistToken.value,
  };

  // 使用 composable 处理同步
  const items = await syncComposable(config);

  // 同步完成后更新本地状态
  // 从 store 中获取最新的 gistId（可能在首次同步时被设置）
  const updatedGistId = settingsStore.gistSync.syncParams.gistId;
  if (updatedGistId) {
    gistId.value = updatedGistId;
  }
  gistLastSyncTime.value = Date.now();
  saveGistConfig();
  // 重置自动同步定时器（以当前完成时刻起算，避免长时间上传后 syncSnapshotTime 已逾期导致立即重跑）
  setupAutoSync({ resetFromNow: true });

  // 如果有可恢复的项目，显示恢复对话框
  if (items && items.length > 0) {
    restorableItems.value = items;
    showRestoreDialog.value = true;
  }
};

// 处理恢复对话框
const handleRestoreItems = async (items: RestorableItem[]) => {
  if (isRestoringRevision.value) {
    resetDeletedItemsRestoreDialog();
    return;
  }

  await restoreDeletedItemsComposable(items);
  resetDeletedItemsRestoreDialog();
  gistLastSyncTime.value = Date.now();
  // 重置自动同步定时器
  setupAutoSync({ resetFromNow: true });
};

const handleCancelRestore = () => {
  if (isRestoringRevision.value) {
    resetDeletedItemsRestoreDialog();
    return;
  }

  resetDeletedItemsRestoreDialog();
};

const handleDeletedItemsRestoreDialogVisibleChange = (visible: boolean) => {
  if (isRestoringRevision.value) {
    resetDeletedItemsRestoreDialog();
    return;
  }

  showRestoreDialog.value = visible;
};

// 删除 Gist
const deleteGist = () => {
  if (isRestoringRevision.value) {
    return;
  }

  if (!gistId.value.trim()) {
    toast.add({
      severity: 'warn',
      summary: t('syncUi.settings.deleteFailed'),
      detail: t('syncUi.settings.configureGistId'),
      life: 3000,
    });
    return;
  }

  if (!gistUsername.value.trim() || !gistToken.value.trim()) {
    toast.add({
      severity: 'warn',
      summary: t('syncUi.settings.deleteFailed'),
      detail: t('syncUi.settings.configureCredentials'),
      life: 3000,
    });
    return;
  }

  // 使用 ConfirmDialog 确认删除
  confirm.require({
    group: 'sync',
    message: t('syncUi.settings.deleteConfirm', { id: gistId.value }),
    header: t('syncUi.settings.deleteHeader'),
    icon: 'pi pi-exclamation-triangle',
    rejectProps: {
      label: t('syncUi.settings.cancel'),
      severity: 'secondary',
    },
    acceptProps: {
      label: t('syncUi.settings.delete'),
      severity: 'danger',
    },
    accept: () => {
      void co(function* () {
        gistSyncing.value = true;
        try {
          const baseConfig = settingsStore.gistSync;
          const config: SyncConfig = {
            ...baseConfig,
            enabled: true,
            syncParams: {
              ...baseConfig.syncParams,
              username: gistUsername.value,
              gistId: gistId.value,
            },
            secret: gistToken.value,
          };

          const result = yield gistSyncService.deleteGist(config);

          if (result.success) {
            // 清除本地 Gist ID
            gistId.value = '';
            void co(function* () {
              try {
                yield settingsStore.setGistId('');
              } catch (error) {
                console.error('[SyncSettingsTab] 清除 Gist ID 失败:', error);
              }
            });
            saveGistConfig();
            toast.add({
              severity: 'success',
              summary: t('syncUi.settings.deleteSucceeded'),
              detail: result.message || t('syncUi.settings.deleted'),
              life: 3000,
            });
          } else {
            toast.add({
              severity: 'error',
              summary: t('syncUi.settings.deleteFailed'),
              detail: result.error || t('syncUi.settings.deleteUnknown'),
              life: 5000,
            });
          }
        } catch (error) {
          toast.add({
            severity: 'error',
            summary: t('syncUi.settings.deleteFailed'),
            detail: localizedErrorMessage(
              error,
              settingsStore.uiLocale,
              'syncUi.settings.deleteUnknown',
            ),
            life: 5000,
          });
        } finally {
          gistSyncing.value = false;
        }
      });
    },
  });
};
</script>

<template>
  <SettingsPanel>
    <!-- 同步方式（N 选 1，同时仅启用一种方式） -->
    <SettingsSection
      :title="t('syncUi.provider.title')"
      :description="t('syncUi.provider.description')"
    >
      <div class="sync-provider-grid" role="radiogroup" :aria-label="t('syncUi.provider.title')">
        <button
          v-for="option in providerOptions"
          :key="option.id"
          type="button"
          role="radio"
          class="sync-provider-card"
          :data-sync-provider="option.id"
          :aria-checked="activeProvider === option.id"
          :disabled="providerSwitchDisabled"
          @click="handleSelectProvider(option.id)"
        >
          <div class="sync-provider-head">
            <i :class="option.icon" class="sync-provider-icon" aria-hidden="true" />
            <span class="sync-provider-title">{{ option.title }}</span>
            <span v-if="option.badge" class="sync-provider-badge">{{ option.badge }}</span>
            <i
              v-if="activeProvider === option.id"
              class="pi pi-check sync-provider-check"
              aria-hidden="true"
            />
          </div>
          <p class="sync-provider-desc">{{ option.description }}</p>
        </button>
      </div>
    </SettingsSection>

    <!-- 切离云同步后的残留未完整标记提示与一键清除 -->
    <div
      v-if="showStaleIncompleteBanner"
      class="rounded-lg border border-amber-500/40 bg-amber-500/10 p-3 space-y-2 text-xs"
      data-testid="sync-stale-incomplete-banner"
    >
      <div class="font-medium text-amber-200">
        {{ t('syncUi.provider.incompleteBannerTitle', { count: cloudStore.incompleteBookCount }) }}
      </div>
      <p class="text-moon/75 leading-relaxed">
        {{ t('syncUi.provider.incompleteBannerDesc') }}
      </p>
      <div>
        <Button
          size="small"
          severity="warn"
          outlined
          icon="pi pi-eraser"
          :loading="isClearingIncomplete"
          :label="t('syncUi.provider.clearIncompleteBtn')"
          data-testid="sync-clear-incomplete-btn"
          @click="handleClearIncompleteMarkers"
        />
      </div>
    </div>

    <!-- 不启用同步 -->
    <SettingsNote v-if="activeProvider === 'none'">
      {{ t('syncUi.provider.noneNotice') }}
    </SettingsNote>

    <!-- Tsukuyomi Cloud E2EE 云同步 -->
    <CloudSyncPanel v-else-if="activeProvider === 'cloud'" />

    <!-- GitHub Gist 同步 -->
    <template v-else>
      <!-- 账号与 Gist -->
      <SettingsSection :title="t('syncUi.settings.title')">
        <template #description>
          {{ t('syncUi.settings.description') }}
          {{ t('syncUi.settings.tokenScope') }} <code>gist</code>
        </template>

        <SettingsField :label="t('syncUi.settings.username')" input-id="gist-username">
          <InputText
            id="gist-username"
            v-model="gistUsername"
            :placeholder="t('syncUi.settings.usernamePlaceholder')"
            class="w-full"
            :disabled="gistInputDisabled"
            @blur="() => saveGistConfig()"
          />
        </SettingsField>

        <SettingsField
          label="GitHub Personal Access Token"
          input-id="gist-token"
          :hint="t('syncUi.settings.tokenHelp')"
        >
          <Password
            v-model="gistToken"
            input-id="gist-token"
            :placeholder="t('syncUi.settings.tokenPlaceholder')"
            fluid
            :disabled="gistInputDisabled"
            :feedback="false"
            toggle-mask
            @blur="() => saveGistConfig()"
          />
        </SettingsField>

        <SettingsField
          :label="t('syncUi.settings.gistIdLabel')"
          input-id="gist-id"
          :hint="t('syncUi.settings.gistIdHelp')"
        >
          <InputText
            id="gist-id"
            v-model="gistId"
            :placeholder="t('syncUi.settings.gistIdPlaceholder')"
            class="w-full"
            :disabled="gistInputDisabled"
            @blur="() => saveGistConfig()"
          />
        </SettingsField>

        <template #actions>
          <Button
            :label="t('syncUi.settings.validateToken')"
            icon="pi pi-check-circle"
            outlined
            :disabled="validateTokenDisabled"
            :loading="gistValidating"
            @click="validateGistToken"
          />
        </template>
      </SettingsSection>

      <!-- 自动同步 -->
      <SettingsSection :title="t('syncUi.settings.autoSyncTitle')">
        <SettingsToggleRow
          input-id="auto-sync-enabled"
          :label="t('syncUi.settings.autoSync')"
          :model-value="autoSyncEnabled"
          :disabled="gistInputDisabled"
          @update:model-value="handleAutoSyncEnabledChange"
        />
        <SettingsField
          v-if="autoSyncEnabled"
          :label="t('syncUi.settings.interval')"
          input-id="sync-interval"
          :hint="t('syncUi.settings.intervalHint', { minutes: syncIntervalMinutes ?? 0 })"
        >
          <InputNumber
            input-id="sync-interval"
            :model-value="syncIntervalMinutes"
            :min="1"
            :max="1440"
            show-buttons
            button-layout="horizontal"
            class="w-40"
            :disabled="gistInputDisabled"
            @focus="stopAutoSync"
            @blur="() => setupAutoSync()"
            @update:model-value="handleSyncIntervalChange"
          />
        </SettingsField>
      </SettingsSection>

      <!-- 立即同步 -->
      <SettingsSection :title="t('syncUi.settings.syncNowTitle')" :description="lastSyncLabel">
        <ForceSyncToggle :disabled="syncActionDisabled" />
        <template #actions>
          <Button
            :label="syncButtonLabel"
            icon="pi pi-sync"
            :severity="syncButtonSeverity"
            :disabled="syncActionDisabled"
            :loading="gistSyncing"
            @click="handleSyncClick"
          />
        </template>
      </SettingsSection>

      <SyncCleanupPanel
        v-if="hasRevisionHistory"
        :config="cleanupConfig"
        @cleaned="handleCleanupCompleted"
      />

      <!-- 修订历史 -->
      <SettingsSection v-if="hasRevisionHistory" :title="t('syncUi.settings.revisions')">
        <template #header-actions>
          <Button
            icon="pi pi-refresh"
            text
            rounded
            size="small"
            :aria-label="t('syncUi.settings.revisions')"
            :disabled="loadRevisionsBtnDisabled"
            :loading="loadingRevisions"
            @click="loadRevisions"
          />
        </template>

        <div v-if="revisions.length > 0" class="space-y-2">
          <SyncRevisionCard
            v-for="revision in revisions"
            :key="revision.version"
            :version="revision.version"
            :committed-at="revision.committedAt"
            :additions="revision.changeStatus.additions"
            :deletions="revision.changeStatus.deletions"
            :files="revision.files"
            :snapshot-book-ids="revision.snapshotBookIds"
            :is-expanded="expandedRevisions.has(revision.version)"
            :is-loading-details="loadingRevisionDetails.has(revision.version)"
            :is-reverting="revertingVersion === revision.version"
            :is-restore-disabled="isRevisionRestoreDisabled(revision.version)"
            @toggle="toggleRevision(revision.version)"
            @revert="(event) => revertToRevision(revision.version, event)"
          />
        </div>

        <p v-if="hasNoRevisions" class="text-sm text-moon/60 text-center py-2">
          {{ t('syncUi.settings.noRevisions') }}
        </p>
        <p v-if="loadingRevisions" class="text-sm text-moon/60 text-center py-2">
          {{ t('syncUi.settings.loading') }}
        </p>
      </SettingsSection>

      <!-- 删除 Gist（危险操作） -->
      <SettingsSection
        tone="danger"
        :title="t('syncUi.settings.dangerTitle')"
        :description="t('syncUi.settings.dangerDescription')"
      >
        <template #actions>
          <Button
            :label="t('syncUi.settings.deleteGist')"
            icon="pi pi-trash"
            severity="danger"
            outlined
            :disabled="deleteGistDisabled"
            :loading="gistSyncing"
            @click="deleteGist"
          />
        </template>
      </SettingsSection>
    </template>

    <!-- 确认对话框（force-sync group 挂在 MainLayout，这里不重复挂） -->
    <ConfirmDialog group="sync" />
    <RestoreDeletedItemsDialog
      :visible="showRestoreDialog"
      :items="restorableItems"
      @update:visible="handleDeletedItemsRestoreDialogVisibleChange"
      @restore="handleRestoreItems"
      @cancel="handleCancelRestore"
    />
  </SettingsPanel>
</template>

<style scoped>
.sync-provider-grid {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 0.75rem;
}

.sync-provider-card {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 0.45rem;
  padding: 0.85rem 0.95rem;
  text-align: left;
  border: 1px solid var(--white-opacity-10);
  border-radius: 12px;
  background: var(--white-opacity-2-5);
  color: var(--moon-50-opacity-85);
  cursor: pointer;
  transition:
    border-color 160ms ease,
    background-color 160ms ease;
}

.sync-provider-card:hover:not(:disabled),
.sync-provider-card[aria-checked='true'] {
  border-color: var(--primary-opacity-80);
  background: var(--primary-opacity-10);
}

.sync-provider-card:disabled {
  opacity: 0.55;
  cursor: not-allowed;
}

.sync-provider-head {
  display: flex;
  align-items: center;
  gap: 0.45rem;
  width: 100%;
}

.sync-provider-icon {
  font-size: 0.9rem;
  color: var(--moon-50-opacity-85);
}

.sync-provider-title {
  font-size: 0.86rem;
  font-weight: 600;
  color: var(--moon-50-opacity-92);
}

.sync-provider-badge {
  padding: 0.08rem 0.4rem;
  border-radius: 999px;
  background: var(--primary-opacity-20);
  color: var(--tsukuyomi-200);
  font-size: 0.68rem;
  font-weight: 500;
}

.sync-provider-check {
  margin-left: auto;
  font-size: 0.8rem;
  color: var(--tsukuyomi-200);
}

.sync-provider-desc {
  margin: 0;
  font-size: 0.76rem;
  line-height: 1.45;
  color: var(--moon-50-opacity-62);
}

@media (max-width: 640px) {
  .sync-provider-grid {
    grid-template-columns: 1fr;
  }
}
</style>
