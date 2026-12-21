import { GistSyncService } from 'src/services/gist-sync-service';
import {
  SyncDataService,
  type RestorableItem,
  type SyncMergeReport,
  type SyncStructureConflict,
} from 'src/services/sync-data-service';
import { useToastWithHistory } from 'src/composables/useToastHistory';
import {
  ensureCloudDataHydratedForSnapshot,
  stripChapterContentByIds,
  type CloudSnapshotHydrationResult,
} from 'src/composables/useCloudSnapshotHydration';
import { CloudIncompleteDataError } from 'src/models/cloud-sync';
import { useAIModelsStore } from 'src/stores/ai-models';
import { useBooksStore } from 'src/stores/books';
import { useCoverHistoryStore } from 'src/stores/cover-history';
import { useSettingsStore } from 'src/stores/settings';
import { MemoryService } from 'src/services/memory-service';
import { ChapterContentService } from 'src/services/chapter-content-service';
import { GlobalConfig } from 'src/services/global-config-cache';
import {
  buildLocalManifest,
  manifestToEntries,
  manifestToHashes,
  manifestMatchesKnownState,
} from 'src/services/sync-manifest-builder';
import {
  normalizeMemoriesForSync,
  sortAIModelsById,
  sortCoversById,
  stripAppSettingsLocalFields,
  stripNovelLocalFields,
} from 'src/utils/sync-strip';
import type { SyncConfig } from 'src/models/sync';
import type { Memory } from 'src/models/memory';
import {
  MANIFEST_FILE_NAME,
  MANIFEST_SCHEMA_VERSION,
  chapterGroupEntryKey,
  entryKeyBookId,
  type GistManifest,
} from 'src/models/manifest';
import { chapterGroupId } from 'src/services/sync-chapter-layout';
import { readFile, type GistFileLike } from 'src/services/gist-sync-incremental';
import { recordStructureBaselines } from 'src/services/sync-chapter-baselines';
import { BookService } from 'src/services/book-service';
import type { Novel } from 'src/models/novel';
import { v4 } from 'uuid';
import {
  effectiveSchemaVersion,
  parseGistManifest,
  UnsupportedManifestVersionError,
} from 'src/utils/manifest-protocol';
import type { AppLocale } from 'src/models/locale';
import type { MessageKey } from 'src/i18n/types';
import { translateText } from 'src/i18n/translate';
import { LocalizedError, localizedErrorMessage } from 'src/utils/localized-error';
import { cloneDeep } from 'lodash';
import { toRaw } from 'vue';
import { canonicalStringify } from 'src/utils/canonical-json';
import {
  captureSyncLocalState,
  canSkipLocalSyncScan,
  syncLocalStateMatchesPayload,
  type SyncLocalState,
} from 'src/services/sync-local-checkpoint';
import {
  bookScanFingerprint,
  buildBookScans,
  invalidateBookScans,
  planBookScan,
  readBookScans,
  writeBookScans,
  type BookScanPlan,
} from 'src/services/sync-book-scan';
import type { SyncBookScan } from 'src/utils/indexed-db';

/** 一轮同步里留在内存中、交给上传原样使用的条目 JSON 的字符数上限 */
const SERIALIZED_KEEP_CHARS = 32 * 1024 * 1024;

/** downloadFromGistWithManifest 的非跳过分支（含 changedEntries/manifest 等字段） */
type DownloadResult = Awaited<ReturnType<GistSyncService['downloadFromGistWithManifest']>>;
type DownloadResultActive = Extract<DownloadResult, { skipped: false }>;

/** 类型守卫：把 DownloadResult 窄化为 active 分支 */
function isActiveDownload(r: DownloadResult | undefined): r is DownloadResultActive {
  return !!r && !r.skipped;
}

/**
 * 同步执行器选项接口
 * 用于控制共享同步逻辑的行为差异
 */
export interface SyncExecutorOptions {
  /** 进度消息前缀，如 '[自动同步] ' 或 '' */
  messagePrefix: string;
  /** 是否为手动同步（控制 applyDownloadedData 是否返回可恢复项） */
  isManualRetrieval: boolean;
  /** 错误回调 */
  onError: (summary: string, detail: string) => void;
  /** 成功回调 */
  onSuccess?: (summary: string, detail: string) => void;
  /** 可选的配置覆盖（用于设置页面传入的临时配置） */
  configOverride?: SyncConfig;
  /**
   * 遇到未完整云端数据标记时的交互确认回调（仅手动 Gist 同步传入；后台自动同步不传，始终安全中止）。
   */
  onIncompleteCloudData?: (
    error: CloudIncompleteDataError,
  ) => Promise<{ proceed: boolean; clearMarkers: boolean }>;
}

/**
 * 同步执行器返回结果
 */
export interface SyncExecutorResult {
  /** 同步是否成功完成 */
  success: boolean;
  /** 可恢复的已删除项目列表（仅手动同步时有值） */
  restorableItems: RestorableItem[];
}

// 整体进度：下载 40%、应用 10%、本地准备 10%、上传 35%、保存状态 5%。
const OVERALL_TOTAL = 100;
const DOWNLOAD_PHASE_MAX = 40;
const APPLY_PHASE_MAX = 10;
const APPLY_PHASE_END = DOWNLOAD_PHASE_MAX + APPLY_PHASE_MAX;
const UPLOAD_PHASE_START = 60;
const UPLOAD_PHASE_END = 95;

/** 伪 CAS 检测到并发写入时的最大重试轮数 */
const MAX_CONCURRENT_WRITE_RETRIES = 3;

/** 结构冲突提示中最多列出的章节数 */
const MAX_LISTED_STRUCTURE_CONFLICTS = 5;

/** 按书籍与章节去重（伪 CAS 重试会重新合并同一章节） */
function uniqueStructureConflicts(conflicts: SyncStructureConflict[]): SyncStructureConflict[] {
  const seen = new Set<string>();
  return conflicts.filter((conflict) => {
    const key = `${conflict.bookId}\u0000${conflict.chapterId}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function formatStructureConflictDetail(
  conflicts: SyncStructureConflict[],
  locale: AppLocale,
): string {
  const t = (key: string, values?: Record<string, string | number>) =>
    executorText(locale, key, values);
  const listed = conflicts
    .slice(0, MAX_LISTED_STRUCTURE_CONFLICTS)
    .map((conflict) => `${conflict.bookTitle} · ${conflict.chapterTitle}`)
    .join(t('listSeparator'));
  const suffix =
    conflicts.length > MAX_LISTED_STRUCTURE_CONFLICTS
      ? t('structureMore', { count: conflicts.length })
      : '';
  return t('structureDetail', { listed, suffix });
}

/** 数据层直接以错误码作为 message 抛出、可能到达同步提示的错误 */
const SYNC_ERROR_CODES = new Set([
  'UNSUPPORTED_ENTITY_SYNC_VERSION',
  'INVALID_LOCALE',
  'INVALID_FORCE_OPERATION',
  'FORCE_OPERATION_CHANGED',
]);

/** 同步执行器的用户可见文案（syncUi.executor.*） */
function executorText(
  locale: AppLocale,
  key: string,
  values: Record<string, string | number> = {},
): string {
  return translateText(locale, `syncUi.executor.${key}` as MessageKey, values);
}

/** 下载结果不能继续同步时的提示（标题与说明的文案键），可以继续时为 null */
function downloadBlocker(download: DownloadResultActive | undefined): [string, string] | null {
  if (!download) return null;
  if (download.schemaVersionTooNew) return ['aborted', 'schemaTooNew'];
  if (!download.failedEntryKeys?.length) return null;
  return download.needsSchemaUpgrade
    ? ['aborted', 'schemaUpgradeReadFailed']
    : ['downloadFailed', 'downloadIncomplete'];
}

/** 远端这一轮改过（或删过）条目的书 */
function remoteTouchedBookIds(download: DownloadResultActive): string[] {
  return [
    ...Object.keys(download.changedEntries),
    ...download.deletedEntries.map((entry) => (typeof entry === 'string' ? entry : entry.key)),
  ]
    .map(entryKeyBookId)
    .filter((bookId): bookId is string => bookId !== null);
}

/**
 * 应用远端数据之前，把远端改过的书的扫描记录作废：应用会改写正文与结构基准，旧结果不能再沿用。
 * 作废不了就整库重新扫描（成功后会用新结果覆盖旧记录）。
 */
async function invalidateScansForRemoteChanges(
  download: DownloadResultActive | undefined,
): Promise<{ scanRecordsUsable: boolean; remoteTouchedBooks: boolean }> {
  if (!download) return { scanRecordsUsable: true, remoteTouchedBooks: false };
  const migrating = download.needsMigration === true;
  const touchedBookIds = remoteTouchedBookIds(download);
  const remoteTouchedBooks = migrating || touchedBookIds.length > 0;
  try {
    await invalidateBookScans(migrating ? undefined : touchedBookIds);
    return { scanRecordsUsable: true, remoteTouchedBooks };
  } catch (error) {
    console.warn('[useSyncExecutor] 作废扫描记录失败，本轮整库重新扫描:', error);
    return { scanRecordsUsable: false, remoteTouchedBooks };
  }
}

/** 协议升级要重写全部条目、首次上传要整库的内容，都不能只扫描变了的书 */
function canScanIncrementally(
  config: SyncConfig,
  download: DownloadResultActive | undefined,
  scanRecordsUsable: boolean,
): boolean {
  return (
    scanRecordsUsable &&
    !!config.syncParams.gistId &&
    download?.needsSchemaUpgrade !== true &&
    config.knownRemoteSchemaVersion === MANIFEST_SCHEMA_VERSION
  );
}

/**
 * 共享同步执行器：基于 manifest 的增量同步
 *
 * 流程：
 *   1. 条件 GET（If-None-Match）下载远端
 *      - 304 跳过 → 直接进入本地变更检测
 *      - 200 且无 manifest → 触发迁移（在 Group 6 中实现；当前回退到 legacy 路径）
 *      - 200 且 schemaVersion 超前 → 报错
 *      - 200 正常 → 选择性反序列化 changed entries
 *   2. 应用 changedEntries 到本地各 store
 *   3. 基于 hash 比对检测本地是否有待上传的变更
 *   4. 伪 CAS 预检 + 增量上传（失败则重试）
 */
/** 去掉章节正文，只保留书籍元数据（与 refreshBookFromStorage 后的 store 形态一致）。 */
function withoutChapterContent(book: Novel): Novel {
  if (!book.volumes) return book;
  return {
    ...book,
    volumes: book.volumes.map((volume) =>
      volume.chapters
        ? {
            ...volume,
            chapters: volume.chapters.map(({ content: _content, ...chapter }) => ({
              ...chapter,
              contentLoaded: false,
            })),
          }
        : volume,
    ),
  };
}

export function useSyncExecutor() {
  const settingsStore = useSettingsStore();
  const aiModelsStore = useAIModelsStore();
  const booksStore = useBooksStore();
  const coverHistoryStore = useCoverHistoryStore();
  const gistSyncService = new GistSyncService(() => settingsStore.uiLocale);
  const toast = useToastWithHistory();
  const t = (key: string, values?: Record<string, string | number>) =>
    executorText(settingsStore.uiLocale, key, values);
  /**
   * 自有错误按当前界面语言渲染，第三方诊断保持原文；
   * 数据层以错误码为 message 的协议错误（见 SYNC_ERROR_CODES）映射为说明，避免提示原始代码。
   */
  const errText = (error: unknown, fallback: string) =>
    error instanceof Error && SYNC_ERROR_CODES.has(error.message)
      ? translateText(settingsStore.uiLocale, `syncUi.codes.${error.message}` as MessageKey)
      : localizedErrorMessage(
          error,
          settingsStore.uiLocale,
          `syncUi.executor.${fallback}` as MessageKey,
        );

  /** 同步结束后提示两方都改过结构的章节；每次同步最多提示一次 */
  const notifyStructureConflicts = (report: SyncMergeReport): void => {
    const conflicts = uniqueStructureConflicts(report.structureConflicts);
    if (conflicts.length === 0) return;
    toast.add({
      severity: 'warn',
      summary: t('structureSummary'),
      detail: formatStructureConflictDetail(conflicts, settingsStore.uiLocale),
      life: 10000,
    });
  };

  /**
   * 解析本轮迭代使用的同步配置。
   *
   * configOverride 只允许提供用户可编辑的静态字段（凭据 / 开关 / 端点）；
   * 动态同步状态（ETag / 已知哈希 / 墓碑 / lastSyncTime / 删除记录）必须始终
   * 读取 live store —— 阶段 2 应用远端数据后会持久化新状态，若阶段 3/4 仍读
   * 点击时刻冻结的浅拷贝，伪 CAS 会拿陈旧 ETag/哈希误报"同步冲突"并阻塞上传。
   */
  const resolveConfig = (configOverride?: SyncConfig): SyncConfig => {
    const live = settingsStore.gistSync;
    if (!configOverride) return live;
    return {
      ...live,
      enabled: configOverride.enabled,
      syncInterval: configOverride.syncInterval,
      syncType: configOverride.syncType,
      syncParams: configOverride.syncParams,
      secret: configOverride.secret,
      apiEndpoint: configOverride.apiEndpoint,
    };
  };

  const ensureSyncStoresInitialized = async (): Promise<void> => {
    await GlobalConfig.ensureInitialized({ ensureSettings: true, ensureBooks: true });

    if (!aiModelsStore.isLoaded && typeof aiModelsStore.loadModels === 'function') {
      await aiModelsStore.loadModels();
    }

    if (!coverHistoryStore.isLoaded && typeof coverHistoryStore.loadCoverHistory === 'function') {
      await coverHistoryStore.loadCoverHistory();
    }
  };

  /**
   * 收集所有书籍的 memories，按 bookId 分组
   */
  const collectMemoriesByBook = async (bookIds: string[]): Promise<Record<string, Memory[]>> => {
    const result: Record<string, Memory[]> = {};
    for (const bookId of bookIds) {
      const memories = await MemoryService.getAllMemories(bookId);
      if (memories.length > 0) {
        result[bookId] = memories;
      }
    }
    return result;
  };

  const localFingerprintInput = () => ({
    appSettings: settingsStore.getAllSettings(),
    aiModels: aiModelsStore.models,
    coverHistory: coverHistoryStore.covers,
    novels: booksStore.books,
  });

  /**
   * 从本地 stores 构建同步上传所需的完整 bundle（manifest + 规范化的各 payload + 合并墓碑）
   * 供 executeSync（阶段 3）和 executeForceSync 复用。
   *
   * 调用前会先 `cleanupOldDeletionRecords`：
   * 让本地 deleted*Ids 与下面构造的 `tombstones` 在同一时间锚点上完成 TTL 过滤，
   * 避免 builder 端的"再过滤"和上传后清理这两层窗口出现 1ms 级漂移。
   */
  /**
   * 读出各本书上次的扫描结果，决定哪些书这一轮可以沿用（见 sync-book-scan）。
   * 读不出来就当作没有可沿用的，整库重新扫描。
   */
  const planIncrementalScan = async (
    books: Novel[],
    config: SyncConfig,
    localState: SyncLocalState,
  ): Promise<{ plan: BookScanPlan; scans: Map<string, SyncBookScan> }> => {
    try {
      const scans = await readBookScans();
      const fingerprints = new Map<string, string>();
      for (const book of books) {
        if (!scans.has(book.id)) continue;
        const fingerprint = await bookScanFingerprint(book, config, localState);
        if (fingerprint) fingerprints.set(book.id, fingerprint);
      }
      const plan = planBookScan({
        novels: books,
        fingerprints,
        scans,
        knownHashes: config.knownRemoteHashes ?? {},
      });
      return { plan, scans };
    } catch (error) {
      console.warn('[useSyncExecutor] 读取扫描记录失败，整库重新扫描:', error);
      return { plan: { reused: {}, reusedBookIds: [] }, scans: new Map() };
    }
  };

  const collectSyncBundleTombstones = (
    freshConfig: SyncConfig,
    reusedBookIds: ReadonlySet<string>,
  ): {
    tombstones: Record<string, string>;
    memoryTombstonesByBook: Record<string, Array<{ id: string; deletedAt: number }>>;
  } => {
    // 合并 manifest 级墓碑（仅 collection 级：novel:<id> / memories:<id>）：
    // - 上次从远端拉取的墓碑快照（knownRemoteTombstones）
    // - 本地的 collection 级删除记录（deletedNovelIds + 整本书 memories 被清空的 deletedMemoryCollections）
    // 过期墓碑（>= TTL）由 buildLocalManifest 兜底再过滤一次
    const tombstones: Record<string, string> = {};
    for (const [k, ds] of Object.entries(freshConfig.knownRemoteTombstones ?? {})) {
      tombstones[k] = ds;
    }
    for (const record of freshConfig.deletedNovelIds ?? []) {
      const key = `novel:${record.id}`;
      const existing = tombstones[key];
      const existingMs = existing ? new Date(existing).getTime() : 0;
      if (!existing || record.deletedAt > existingMs) {
        tombstones[key] = new Date(record.deletedAt).toISOString();
      }
    }

    // 单条 memory 的删除：按 bookId 归集为 envelope 的 tombstones 字段
    // （collection 级的整本删除走上面的 manifest tombstones 通道）
    // 旧记录可能没有 bookId（升级前写入），跳过 envelope 注入但仍参与 TTL 修剪。
    const memoryTombstonesByBook: Record<string, Array<{ id: string; deletedAt: number }>> = {};
    for (const record of freshConfig.deletedMemoryIds ?? []) {
      // 沿用扫描结果的书，记忆条目也一并沿用（删除记录已经算在指纹里）
      if (!record.bookId || reusedBookIds.has(record.bookId)) continue;
      const list =
        memoryTombstonesByBook[record.bookId] ?? (memoryTombstonesByBook[record.bookId] = []);
      list.push({ id: record.id, deletedAt: record.deletedAt });
    }

    return { tombstones, memoryTombstonesByBook };
  };

  const hydrateCloudForGistUpload = async (
    books: Novel[],
    onIncompleteCloudData?: SyncExecutorOptions['onIncompleteCloudData'],
  ): Promise<
    | { status: 'ok'; result: CloudSnapshotHydrationResult; allowLocalOnly: boolean }
    | { status: 'cancelled' }
  > => {
    try {
      const result = await ensureCloudDataHydratedForSnapshot(books);
      return { status: 'ok', result, allowLocalOnly: false };
    } catch (error) {
      if (!(error instanceof CloudIncompleteDataError) || !onIncompleteCloudData) {
        throw error;
      }
      const decision = await onIncompleteCloudData(error);
      if (!decision.proceed) {
        return { status: 'cancelled' };
      }
      const result = await ensureCloudDataHydratedForSnapshot(books, {
        allowLocalOnly: true,
        clearIncompleteMarkers: decision.clearMarkers,
      });
      return { status: 'ok', result, allowLocalOnly: true };
    }
  };

  const loadBooksAndMemoriesForBundle = async (
    freshConfig: SyncConfig,
    localState: SyncLocalState | undefined,
    options: {
      incremental?: boolean;
      preHydratedChapterIds?: ReadonlySet<string>;
      allowLocalOnly?: boolean;
    },
  ) => {
    // 若同时启用了 Tsukuyomi Cloud，先补齐尚未缓存或已失效的云端章节正文与历史记忆；
    // 密文库锁定或网络不可用时默认抛错中止，仅在用户手动确认 allowLocalOnly 后降级放行。
    const newlyHydrated = await ensureCloudDataHydratedForSnapshot(
      toRaw(booksStore.books),
      options.allowLocalOnly ? { allowLocalOnly: true } : undefined,
    );
    const hydratedChapterIds = new Set([
      ...(options.preHydratedChapterIds ?? []),
      ...newlyHydrated.hydratedChapterIds,
    ]);
    const hasNewlyHydrated =
      newlyHydrated.hydratedChapterIds.size > 0 || newlyHydrated.hydratedMemoryBookIds.size > 0;
    // toRaw：整本书的遍历不必经过响应式代理（补齐后重读最新书库快照）
    const books = toRaw(booksStore.books);
    const effectiveLocalState =
      hasNewlyHydrated && localState !== undefined
        ? await captureSyncLocalState(localFingerprintInput(), freshConfig)
        : localState;
    const incremental = options.incremental === true && effectiveLocalState !== undefined;
    const { plan, scans: priorScans } = incremental
      ? await planIncrementalScan(books, freshConfig, effectiveLocalState)
      : { plan: { reused: {}, reusedBookIds: [] } as BookScanPlan, scans: undefined };
    const reusedBookIds = new Set(plan.reusedBookIds);
    const booksToScan = books.filter((book) => !reusedBookIds.has(book.id));
    const booksForLoad = stripChapterContentByIds(booksToScan, hydratedChapterIds);
    // 本地没变的书不读正文、不读记忆
    const novelsLoaded =
      incremental && booksForLoad.length === 0
        ? []
        : await ChapterContentService.loadAllChapterContentsForNovels(booksForLoad);
    const rawMemoriesByBook = await collectMemoriesByBook(booksToScan.map((book) => book.id));
    return {
      books,
      effectiveLocalState,
      plan,
      priorScans,
      reusedBookIds,
      novelsLoaded,
      rawMemoriesByBook,
    };
  };

  const buildLocalSyncBundle = async (
    config: SyncConfig,
    localState?: SyncLocalState,
    options: {
      /** 强制推送会在上传前改写书籍，算好的 JSON 用不上，不必留着占内存 */
      keepSerialized?: boolean;
      /** 沿用本地没变的书上次的扫描结果；协议升级、强制推送、首次上传都要整库的内容 */
      incremental?: boolean;
      /** 进入 buildLocalSyncBundle 前已补齐过的云端章节 ID 集合 */
      preHydratedChapterIds?: ReadonlySet<string>;
      /** 用户已确认仅基于本机已有数据继续 Gist 同步 */
      allowLocalOnly?: boolean;
    } = {},
  ) => {
    const keepSerialized = options.keepSerialized ?? true;
    // 先修剪本地 deleted*Ids；buildLocalManifest 会再做一次墓碑级过滤兜底。
    try {
      await settingsStore.cleanupOldDeletionRecords();
    } catch (error) {
      console.warn('[useSyncExecutor] 修剪过期删除记录失败，继续上传:', error);
    }
    // 修剪后重新读取最新 config（上面 await 期间 store 已更新）
    const freshConfig: SyncConfig = settingsStore.gistSync ?? config;
    const {
      books,
      effectiveLocalState,
      plan,
      priorScans,
      reusedBookIds,
      novelsLoaded,
      rawMemoriesByBook,
    } = await loadBooksAndMemoriesForBundle(freshConfig, localState, options);

    // 书籍与记忆不再整份深拷贝：buildLocalManifest 把每个条目只序列化一次，
    // 算哈希的那段 JSON 原样交给上传（见 `serialized`），所以伪 CAS 等待期间界面再怎么改，
    // 写上去的字节也一定对得上哈希。设置、模型与封面很小，仍深拷贝成独立快照。
    const novelsWithContent = novelsLoaded.map(stripNovelLocalFields);
    const memoriesByBook = normalizeMemoriesForSync(rawMemoriesByBook);
    const aiModelsForSync = cloneDeep(sortAIModelsById(aiModelsStore.models));
    const coverHistoryForSync = cloneDeep(sortCoversById(coverHistoryStore.covers));
    const appSettingsForSync = cloneDeep(
      stripAppSettingsLocalFields(settingsStore.getAllSettings()),
    );
    const { tombstones, memoryTombstonesByBook } = collectSyncBundleTombstones(
      freshConfig,
      reusedBookIds,
    );

    // 只留与已知远端不同的条目（也就是这一轮要上传的）；总量过大时其余的由上传从载荷
    // 重新序列化并核对哈希，避免整个书库的 JSON 同时留在内存里。
    const knownHashes = freshConfig.knownRemoteHashes ?? {};
    const serialized = new Map<string, string>();
    let serializedChars = 0;
    const localManifest = await buildLocalManifest(
      {
        appSettings: appSettingsForSync,
        aiModels: aiModelsForSync,
        coverHistory: coverHistoryForSync,
        novels: novelsWithContent,
        memoriesByBook,
        memoryTombstonesByBook,
        tombstones,
      },
      {
        reused: plan.reused,
        serialized,
        retain: (key, hash, json) => {
          if (!keepSerialized || knownHashes[key] === hash) return false;
          if (serializedChars + json.length > SERIALIZED_KEEP_CHARS) return false;
          serializedChars += json.length;
          return true;
        },
      },
    );

    // 本轮扫描过的书留作下一轮沿用；只在同步完全成功后写入（见 recordBookScans）
    const scannedById = new Map(novelsWithContent.map((novel) => [novel.id, novel]));
    let pendingScans: SyncBookScan[] = [];
    if (effectiveLocalState) {
      try {
        pendingScans = await buildBookScans({
          scanned: novelsWithContent,
          entries: localManifest.entries,
          config: freshConfig,
          state: effectiveLocalState,
        });
      } catch (error) {
        console.warn('[useSyncExecutor] 整理扫描记录失败，下一轮重新扫描:', error);
      }
    }

    return {
      localState: effectiveLocalState,
      localManifest,
      serialized,
      pendingScans,
      priorScans,
      /** 扫描时的已知远端哈希：用来判断一个正文组这一轮有没有上传 */
      knownHashesAtScan: knownHashes,
      unloadedBookIds: plan.reusedBookIds,
      /** 书库里的全部书（扫描过的换成扫描时的快照），供检查点核对指纹 */
      libraryNovels: books.map((book) => scannedById.get(book.id) ?? book),
      appSettingsForSync,
      aiModelsForSync,
      coverHistoryForSync,
      novelsWithContent,
      memoriesByBook,
      memoryTombstonesByBook,
      tombstones,
    };
  };

  /**
   * 构建下载阶段的进度回调：把 downloadResult 的 0-100% 映射到整体的 downloading 区段
   */
  const makeDownloadProgressHandler = (prefixMsg: (m: string) => string) => {
    return (progress: { current: number; total: number; message: string }) => {
      const mapped =
        progress.total > 0
          ? Math.round((progress.current / progress.total) * DOWNLOAD_PHASE_MAX)
          : 0;
      settingsStore.updateSyncProgress({
        stage: 'downloading',
        current: mapped,
        total: OVERALL_TOTAL,
        message: prefixMsg(progress.message),
      });
    };
  };

  /**
   * 构建上传阶段的进度回调：把 uploadResult 的 0-100% 映射到整体的 uploading 区段
   */
  const makeUploadProgressHandler = (prefixMsg: (m: string) => string) => {
    return (progress: { current: number; total: number; message: string }) => {
      const uploadPhaseRange = UPLOAD_PHASE_END - UPLOAD_PHASE_START;
      const mapped =
        progress.total > 0
          ? UPLOAD_PHASE_START + Math.round((progress.current / progress.total) * uploadPhaseRange)
          : UPLOAD_PHASE_START;
      settingsStore.updateSyncProgress({
        stage: 'uploading',
        current: mapped,
        total: OVERALL_TOTAL,
        message: prefixMsg(progress.message),
      });
    };
  };

  /** 传输完成后仍需保存同步状态和本地基准，最后 5% 留给这些步骤。 */
  const beginFinalizing = (prefixMsg: (m: string) => string) => {
    settingsStore.updateSyncProgress({
      stage: 'finalizing',
      message: prefixMsg(t('savingState')),
      current: UPLOAD_PHASE_END,
      total: OVERALL_TOTAL,
    });
  };

  /**
   * 阶段 1：下载远端数据（带 manifest）。失败返回错误（执行器退出）；成功返回 downloadResult。
   * 无 gistId 时返回 undefined（首次同步）。
   */
  const runDownloadPhase = async (
    config: SyncConfig,
    prefixMsg: (m: string) => string,
    onError: SyncExecutorOptions['onError'],
  ): Promise<
    | {
        ok: true;
        result:
          Awaited<ReturnType<typeof gistSyncService.downloadFromGistWithManifest>> | undefined;
      }
    | { ok: false }
  > => {
    settingsStore.updateSyncProgress({
      stage: 'downloading',
      message: prefixMsg(t('checkingRemote')),
      current: 0,
      total: OVERALL_TOTAL,
    });

    if (!config.syncParams.gistId) {
      return { ok: true, result: undefined };
    }

    try {
      const result = await gistSyncService.downloadFromGistWithManifest(
        config,
        makeDownloadProgressHandler(prefixMsg),
        booksStore.books,
      );
      return { ok: true, result };
    } catch (error) {
      const errorMsg = errText(error, 'downloadUnknown');
      console.error('[useSyncExecutor] 同步下载失败:', errorMsg);
      onError(t('downloadFailed'), errorMsg);
      return { ok: false };
    }
  };

  /**
   * 一次性迁移路径：远端无 manifest 时走 legacy 下载+合并，随后清空 known 状态让后续常规上传产出新布局
   */
  const runLegacyMigration = async (
    config: SyncConfig,
    downloadResult: DownloadResultActive,
    prefixMsg: (m: string) => string,
    options: SyncExecutorOptions,
    restorableItems: RestorableItem[],
    report: SyncMergeReport,
  ): Promise<boolean> => {
    const { onError } = options;
    settingsStore.updateSyncProgress({
      stage: 'downloading',
      message: prefixMsg(t('migrating')),
      current: DOWNLOAD_PHASE_MAX / 2,
      total: OVERALL_TOTAL,
    });

    let legacyDownload;
    try {
      legacyDownload = await gistSyncService.downloadFromGist(config);
    } catch (error) {
      const errorMsg = errText(error, 'migrationDownloadFailed');
      console.error('[useSyncExecutor] 迁移下载失败:', errorMsg);
      onError(t('migrationFailed'), t('migrationRetry', { error: errorMsg }));
      return false;
    }

    if (!legacyDownload.success) {
      const errorMsg = legacyDownload.error || t('legacyDownloadFailed');
      onError(t('migrationFailed'), t('migrationRetry', { error: errorMsg }));
      return false;
    }

    if (legacyDownload.data) {
      try {
        const applied = await SyncDataService.applyDownloadedData(
          legacyDownload.data,
          undefined,
          options.isManualRetrieval,
          report,
        );
        restorableItems.push(...applied);
      } catch (error) {
        const errorMsg = errText(error, 'legacyApplyFailed');
        console.error('[useSyncExecutor] 迁移 apply 失败:', errorMsg);
        onError(t('migrationFailed'), t('migrationRolledBack', { error: errorMsg }));
        return false;
      }
    }

    // 清空 knownRemoteHashes/Entries，使后续 uploadToGistIncremental 将所有条目视为新增
    try {
      await settingsStore.recordRemoteSyncState({
        etag: downloadResult.remoteETag,
        hashes: {},
        entries: {},
      });
    } catch (error) {
      console.error('[useSyncExecutor] 保存迁移状态失败:', error);
    }

    settingsStore.updateSyncProgress({
      stage: 'applying',
      message: prefixMsg(t('migrationMerged')),
      current: APPLY_PHASE_END,
      total: OVERALL_TOTAL,
    });
    return true;
  };

  /**
   * 下载并应用成功后记下新的远端状态。哈希、条目、协议版本、墓碑与 ETag 一次写入：
   * 写入失败时一个字段都不推进，下一轮仍会重拉远端。
   */
  const persistDownloadedState = async (downloadResult: DownloadResultActive) => {
    const manifest = downloadResult.manifest;
    await settingsStore.recordRemoteSyncState({
      etag: downloadResult.remoteETag,
      tombstones: downloadResult.remoteTombstones,
      ...(manifest
        ? {
            hashes: manifestToHashes(manifest),
            entries: manifestToEntries(manifest),
            schemaVersion: effectiveSchemaVersion(manifest),
          }
        : {}),
    });
  };

  /**
   * 阶段 2：应用 changedEntries 并持久化已知远端状态。失败时调用 onError 并返回 false。
   */
  const runApplyPhase = async (
    downloadResult: DownloadResultActive,
    prefixMsg: (m: string) => string,
    onError: SyncExecutorOptions['onError'],
    report: SyncMergeReport,
  ): Promise<boolean> => {
    settingsStore.updateSyncProgress({
      stage: 'applying',
      message: prefixMsg(t('applying')),
      current: DOWNLOAD_PHASE_MAX,
      total: OVERALL_TOTAL,
    });

    let applyFailedKeys: string[] = [];
    try {
      applyFailedKeys =
        (await SyncDataService.applyPartialRemoteData(downloadResult.changedEntries, report)) ?? [];
      if (applyFailedKeys.length)
        throw new LocalizedError('SYNC_APPLY_INCOMPLETE', 'syncUi.executor.applyIncomplete');
      if (downloadResult.deletedEntries.length > 0) {
        await SyncDataService.applyRemoteDeletions(downloadResult.deletedEntries);
      }
      await persistDownloadedState(downloadResult);
    } catch (error) {
      const errorMsg = errText(error, 'applyUnknown');
      console.error('[useSyncExecutor] 应用失败:', errorMsg);
      onError(t('applyFailed'), errorMsg);
      return false;
    }

    settingsStore.updateSyncProgress({
      stage: 'applying',
      message: prefixMsg(t('applied')),
      current: APPLY_PHASE_END,
      total: OVERALL_TOTAL,
    });
    return true;
  };

  /**
   * 诊断日志：打印哪些 entry 触发了上传（local hash vs known hash 差异）
   */
  const logUploadDiffs = (
    localHashes: Record<string, string>,
    knownHashes: Record<string, string>,
  ): void => {
    const diffs: Array<{ key: string; local: string; known: string | undefined }> = [];
    for (const [key, localHash] of Object.entries(localHashes)) {
      const known = knownHashes[key];
      if (known !== localHash) {
        diffs.push({ key, local: localHash.slice(0, 12), known: known?.slice(0, 12) });
      }
    }
    for (const key of Object.keys(knownHashes)) {
      if (!(key in localHashes)) {
        diffs.push({ key, local: '(absent)', known: knownHashes[key]?.slice(0, 12) });
      }
    }
    console.info('[useSyncExecutor] 检测到本地变更，将上传:', diffs);
  };

  /**
   * 从 verify 返回的 gist files 中提取 manifest.json 并计算其 hashes。
   * 用于伪 CAS 内容相等性兜底：ETag 抖动（GitHub 后端漂移、description 写入、
   * 用户在 web UI 编辑非 manifest 文件等）会让 verify 误报 'changed'，但若远端
   * manifest 跟踪的内容未变，应当视为 unchanged。
   *
   * 失败（缺文件 / 截断且无 raw_url / 解析异常）一律返回 null —— 落回常规重试路径。
   */
  const tryReadRemoteManifest = async (
    files: Record<string, unknown> | undefined,
  ): Promise<GistManifest | null> => {
    if (!files) return null;
    try {
      const content = await readFile(
        MANIFEST_FILE_NAME,
        files as Record<string, GistFileLike>,
        async (url) => {
          const resp = await fetch(url);
          if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
          return resp.text();
        },
      );
      if (!content) return null;
      return parseGistManifest(content);
    } catch {
      return null;
    }
  };

  /**
   * 伪 CAS 预检：若远端自上次已知 ETag 之后发生变化，返回 'conflict'（重试）或 'abort'（退出）；
   * 未变化返回 'unchanged'；失败返回 'error'。
   *
   * 当 verify 报 'changed' 时，先用远端 manifest 的 hashes 与 `knownRemoteHashes` 做内容相等性兜底：
   * 一致则视为 'unchanged'，避免单设备场景下的 ETag 抖动误报"其他设备正在频繁写入"。
   */
  const runPseudoCasCheck = async (
    latestConfig: SyncConfig,
    prefixMsg: (m: string) => string,
    onError: SyncExecutorOptions['onError'],
    retriesRemaining: number,
  ): Promise<
    | { status: 'unchanged'; etag?: string; verifiedAt?: number }
    | { status: 'retry'; files: Record<string, unknown> }
    | { status: 'abort' }
  > => {
    settingsStore.updateSyncProgress({
      stage: 'uploading',
      message: prefixMsg(t('checkingConcurrent')),
      current: UPLOAD_PHASE_START,
      total: OVERALL_TOTAL,
    });

    if (!latestConfig.syncParams.gistId || !latestConfig.lastRemoteETag) {
      return { status: 'unchanged' };
    }

    try {
      const verify = await gistSyncService.verifyRemoteUnchanged(latestConfig);
      // verifiedAt 让上传的首批 PATCH 省去紧接着的同一个条件 GET
      if (verify.status === 'unchanged') {
        return { status: 'unchanged', etag: verify.etag, verifiedAt: Date.now() };
      }

      // ETag 报"changed"，先尝试基于 manifest 内容判定是否真的有冲突
      const remoteManifest = await tryReadRemoteManifest(verify.files);
      if (remoteManifest && manifestMatchesKnownState(remoteManifest, latestConfig)) {
        console.info('[useSyncExecutor] 伪 CAS：ETag 漂移但远端 manifest 内容未变，视为 unchanged');
        return { status: 'unchanged', etag: verify.etag, verifiedAt: Date.now() };
      }

      // 真冲突
      if (retriesRemaining > 0) {
        console.info(
          `[useSyncExecutor] 伪 CAS 检测到并发写入，重试中（剩余 ${retriesRemaining} 次）`,
        );
        return { status: 'retry', files: verify.files };
      }
      onError(t('conflict'), t('concurrentWrites'));
      return { status: 'abort' };
    } catch (error) {
      const errorMsg = errText(error, 'casFailed');
      console.error('[useSyncExecutor] 伪 CAS 失败:', errorMsg);
      onError(t('syncFailed'), errorMsg);
      return { status: 'abort' };
    }
  };

  /**
   * 首次同步：无 gistId，走 legacy `uploadToGist` 完成 Gist 创建；
   * 下一轮同步自然会走增量路径
   */
  const runFirstTimeUpload = async (
    latestConfig: SyncConfig,
    bundle: Awaited<ReturnType<typeof buildLocalSyncBundle>>,
    syncSnapshotTime: number,
    prefixMsg: (m: string) => string,
    options: SyncExecutorOptions,
    restorableItems: RestorableItem[],
  ): Promise<SyncExecutorResult> => {
    const { onError, onSuccess } = options;
    try {
      // 使用与增量路径同一份 bundle：appSettings 已 strip syncs（GitHub token
      // 属于设备本地字段，绝不能写进 Gist），novels 已带内容且去除本地字段
      const uploadResult = await gistSyncService.uploadToGist(
        latestConfig,
        {
          aiModels: bundle.aiModelsForSync,
          appSettings: bundle.appSettingsForSync,
          novels: bundle.novelsWithContent,
          coverHistory: bundle.coverHistoryForSync,
          memories: Object.values(bundle.memoriesByBook).flat(),
        },
        makeUploadProgressHandler(prefixMsg),
      );
      if (!uploadResult.success) {
        // Gist 可能已创建、仅上传后验证失败——必须持久化 gistId，
        // 否则重试会再创建一个 Gist，留下孤儿并造成多设备指向分裂
        if (uploadResult.gistId) {
          await settingsStore.setGistId(uploadResult.gistId);
        }
        onError(t('uploadFailed'), uploadResult.error || t('createFailed'));
        return { success: false, restorableItems };
      }
      beginFinalizing(prefixMsg);
      if (uploadResult.gistId) {
        await settingsStore.setGistId(uploadResult.gistId);
      }
      await settingsStore.updateLastSyncTime(syncSnapshotTime);
      await recordSyncedStructureBaselines(bundle, 'all');
      settingsStore.updateSyncProgress({
        stage: 'finalizing',
        message: prefixMsg(t('syncDone')),
        current: OVERALL_TOTAL,
        total: OVERALL_TOTAL,
      });
      if (onSuccess) onSuccess(t('syncDone'), t('firstSynced'));
      return { success: true, restorableItems };
    } catch (error) {
      const errorMsg = errText(error, 'uploadUnknown');
      onError(t('uploadFailed'), errorMsg);
      return { success: false, restorableItems };
    }
  };

  /**
   * 同步完全成功后写入章节结构基准：逐章节确认所在正文组的哈希与最终远端一致，
   * 不能仅凭书籍元数据一致就认定正文已同步。用 bundle（上传时序列化的那份数据）计算，
   * 不读取当前本地数据，避免上传期间的本地修改被误记为远端结构。
   * 覆盖两种情况：上传成功（远端哈希 = 本次上传的 manifest），以及无需上传时
   * 为本地与远端逐字一致、但升级前还没有基准的书补写。
   * `remoteHashes` 为 'all' 表示整个 bundle 都已上传（首次创建 Gist）。
   */
  const recordSyncedStructureBaselines = async (
    bundle: Awaited<ReturnType<typeof buildLocalSyncBundle>>,
    remoteHashes: Record<string, string> | 'all',
  ): Promise<boolean> => {
    const localHashes = manifestToHashes(bundle.localManifest);
    // 上次同步成功时基准已经写好、此后本地与远端都没动过的正文组：基准还在就不必重算。
    // 这一轮刚上传的组（扫描时与已知远端不同）即使内容和上次记录相同也要重写。
    const trustExisting = new Set<string>();
    const synced = bundle.novelsWithContent.map((novel) => {
      const prior = bundle.priorScans?.get(novel.id)?.entries;
      return {
        ...novel,
        volumes: (novel.volumes ?? []).map((volume) => ({
          ...volume,
          chapters: (volume.chapters ?? []).filter((chapter) => {
            if (remoteHashes === 'all') return true;
            const key = chapterGroupEntryKey(novel.id, chapterGroupId(chapter.id));
            const hash = localHashes[key];
            if (hash === undefined || hash !== remoteHashes[key]) return false;
            if (prior?.[key]?.hash === hash && bundle.knownHashesAtScan[key] === hash)
              trustExisting.add(chapter.id);
            return true;
          }),
        })),
      };
    });
    return recordStructureBaselines(synced, { trustExisting });
  };

  /**
   * 同步完全成功后，把本轮扫描过的书记下来供下一轮沿用。
   * 一条记录意味着「这些条目与远端一致，结构基准也已写好」，所以基准没写成、
   * 或条目与最终远端哈希不一致的书不记。
   */
  const recordBookScans = async (
    bundle: Awaited<ReturnType<typeof buildLocalSyncBundle>>,
    remoteHashes: Record<string, string>,
    baselinesRecorded: boolean,
  ): Promise<void> => {
    if (!baselinesRecorded || !bundle.localState) return;
    try {
      const confirmed = bundle.pendingScans.filter((scan) =>
        Object.entries(scan.entries).every(([key, entry]) => remoteHashes[key] === entry.hash),
      );
      await writeBookScans(
        confirmed,
        bundle.libraryNovels.map((novel) => novel.id),
      );
    } catch (error) {
      console.warn('[useSyncExecutor] 保存扫描记录失败，下一轮重新扫描:', error);
    }
  };

  /** 只有真实载荷、当前本地状态和最终远端哈希都匹配，才持久化快速路径检查点。 */
  const confirmLocalCheckpoint = async (
    bundle: Awaited<ReturnType<typeof buildLocalSyncBundle>>,
    baselinesRecorded: boolean,
  ): Promise<void> => {
    if (
      !baselinesRecorded ||
      !bundle.localState ||
      typeof settingsStore.updateLocalSyncCheckpoint !== 'function'
    )
      return;
    try {
      const config = resolveConfig();
      const hashes = manifestToHashes(bundle.localManifest);
      if (canonicalStringify(hashes) !== canonicalStringify(config.knownRemoteHashes ?? {})) return;
      const input = {
        appSettings: bundle.appSettingsForSync,
        aiModels: bundle.aiModelsForSync,
        coverHistory: bundle.coverHistoryForSync,
        novels: bundle.libraryNovels,
      };
      if (!(await syncLocalStateMatchesPayload(bundle.localState, input, config))) return;
      const current = await captureSyncLocalState(localFingerprintInput(), config);
      if (current?.fingerprint !== bundle.localState.fingerprint) return;
      await settingsStore.updateLocalSyncCheckpoint({
        version: 1,
        fingerprint: current.fingerprint,
        hashes,
      });
    } catch (error) {
      console.warn('[useSyncExecutor] 保存本地同步检查点失败，下次使用完整扫描:', error);
    }
  };

  /**
   * 上传成功后一次写入新的远端状态（ETag / hashes / entries / tombstones / lastSyncTime）。
   * 整块独立 try/catch：持久化失败不应影响"上传已成功"的返回值。
   */
  const persistUploadState = async (
    uploadResult: Awaited<ReturnType<typeof gistSyncService.uploadToGistIncremental>>,
    syncSnapshotTime: number,
  ): Promise<void> => {
    try {
      const uploadedTombstones: Record<string, string> = {};
      for (const [k, v] of Object.entries(uploadResult.manifest.tombstones ?? {})) {
        uploadedTombstones[k] = v.deletedAt;
      }
      await settingsStore.recordRemoteSyncState({
        etag: uploadResult.remoteETag,
        hashes: manifestToHashes(uploadResult.manifest),
        entries: manifestToEntries(uploadResult.manifest),
        schemaVersion: uploadResult.manifest.schemaVersion,
        tombstones: uploadedTombstones,
        // lastSyncTime 必须锚定到本地快照构建时刻：上传期间的本地新增/编辑
        // 不在本次 bundle 中，其 lastEdited 必须大于 lastSyncTime 才能在
        // 下轮合并的"本地独有项"判定中存活
        lastSyncTime: syncSnapshotTime,
      });
      await settingsStore.cleanupOldDeletionRecords();
    } catch (error) {
      console.error('[useSyncExecutor] 更新同步状态失败:', error);
    }
  };

  /**
   * 阶段 4：增量上传到已存在 Gist，并持久化新的远端状态
   */
  const runIncrementalUpload = async (
    latestConfig: SyncConfig,
    bundle: Awaited<ReturnType<typeof buildLocalSyncBundle>>,
    syncSnapshotTime: number,
    remoteFilesSnapshot: Record<string, unknown>,
    prefixMsg: (m: string) => string,
    options: SyncExecutorOptions,
    restorableItems: RestorableItem[],
    remoteVerifiedAt?: number,
  ): Promise<SyncExecutorResult> => {
    const { onError, onSuccess } = options;
    try {
      const uploadResult = await gistSyncService.uploadToGistIncremental(
        latestConfig,
        {
          appSettings: bundle.appSettingsForSync,
          aiModels: bundle.aiModelsForSync,
          coverHistory: bundle.coverHistoryForSync,
          novels: bundle.novelsWithContent,
          memoriesByBook: bundle.memoriesByBook,
          memoryTombstonesByBook: bundle.memoryTombstonesByBook,
          tombstones: bundle.tombstones,
          ...(bundle.unloadedBookIds.length > 0 ? { unloadedBookIds: bundle.unloadedBookIds } : {}),
        },
        remoteFilesSnapshot as Parameters<typeof gistSyncService.uploadToGistIncremental>[2],
        makeUploadProgressHandler(prefixMsg),
        {
          preparedManifest: bundle.localManifest,
          preparedJson: bundle.serialized,
          ...(remoteVerifiedAt !== undefined ? { remoteVerifiedAt } : {}),
        },
      );

      beginFinalizing(prefixMsg);
      await persistUploadState(uploadResult, syncSnapshotTime);
      const remoteHashes = manifestToHashes(uploadResult.manifest);
      const baselinesRecorded = await recordSyncedStructureBaselines(bundle, remoteHashes);
      await recordBookScans(bundle, remoteHashes, baselinesRecorded);
      await confirmLocalCheckpoint(bundle, baselinesRecorded);

      settingsStore.updateSyncProgress({
        stage: 'finalizing',
        message: prefixMsg(t('syncDone')),
        current: OVERALL_TOTAL,
        total: OVERALL_TOTAL,
      });

      if (onSuccess) onSuccess(t('syncDone'), t('synced'));
      return { success: true, restorableItems };
    } catch (error) {
      const errorMsg = errText(error, 'uploadUnknown');
      console.error('[useSyncExecutor] 上传失败:', errorMsg);
      onError(t('uploadFailed'), errorMsg);
      return { success: false, restorableItems };
    }
  };

  /**
   * 无需上传分支：仅更新 lastSyncTime、清理过期墓碑，并报告成功
   */
  const finalizeNoUploadNeeded = async (
    bundle: Awaited<ReturnType<typeof buildLocalSyncBundle>> | undefined,
    knownHashes: Record<string, string>,
    syncSnapshotTime: number,
    prefixMsg: (m: string) => string,
    onSuccess: SyncExecutorOptions['onSuccess'],
    restorableItems: RestorableItem[],
  ): Promise<SyncExecutorResult> => {
    beginFinalizing(prefixMsg);
    try {
      await settingsStore.updateLastSyncTime(syncSnapshotTime);
      await settingsStore.cleanupOldDeletionRecords();
    } catch (error) {
      console.error('[useSyncExecutor] 更新同步状态失败:', error);
    }
    if (bundle) {
      const baselinesRecorded = await recordSyncedStructureBaselines(bundle, knownHashes);
      await recordBookScans(bundle, knownHashes, baselinesRecorded);
      await confirmLocalCheckpoint(bundle, baselinesRecorded);
    }
    settingsStore.updateSyncProgress({
      stage: 'finalizing',
      message: prefixMsg(t('doneNoChanges')),
      current: OVERALL_TOTAL,
      total: OVERALL_TOTAL,
    });
    if (onSuccess) onSuccess(t('syncDone'), t('upToDate'));
    return { success: true, restorableItems };
  };

  /**
   * 阶段 3：补齐云端缺口、计算本地 manifest 并判断是否需要上传。
   */
  const prepareLocalUploadStage = async (
    options: SyncExecutorOptions,
    activeDownload: DownloadResultActive | undefined,
    scanRecordsUsable: boolean,
    remoteTouchedBooks: boolean,
    prefixMsg: (m: string) => string,
    restorableItems: RestorableItem[],
  ): Promise<
    | { status: 'done'; result: SyncExecutorResult }
    | {
        status: 'upload';
        latestConfig: SyncConfig;
        bundle: Awaited<ReturnType<typeof buildLocalSyncBundle>>;
        syncSnapshotTime: number;
      }
  > => {
    const { onError, onSuccess, configOverride } = options;
    // 快照时刻取在 bundle 构建之前：此后发生的任何本地编辑都不在本次上传中，
    // 它们的 lastEdited 必须 > lastSyncTime（见 persistUploadState）
    const syncSnapshotTime = Date.now();
    settingsStore.updateSyncProgress({
      stage: 'preparing',
      message: prefixMsg(t('preparingLocal')),
      current: APPLY_PHASE_END,
      total: OVERALL_TOTAL,
    });
    const latestConfig = resolveConfig(configOverride);
    const knownHashes = latestConfig.knownRemoteHashes ?? {};
    let preHydrated: CloudSnapshotHydrationResult;
    let allowLocalOnly = false;
    try {
      const outcome = await hydrateCloudForGistUpload(
        toRaw(booksStore.books),
        options.onIncompleteCloudData,
      );
      if (outcome.status === 'cancelled') {
        settingsStore.resetSyncProgress();
        return { status: 'done', result: { success: false, restorableItems } };
      }
      preHydrated = outcome.result;
      allowLocalOnly = outcome.allowLocalOnly;
    } catch (error) {
      const errorMsg = errText(error, 'uploadUnknown');
      console.error('[useSyncExecutor] 补齐云端数据失败:', errorMsg);
      onError(t('uploadFailed'), errorMsg);
      return { status: 'done', result: { success: false, restorableItems } };
    }
    const localState = await captureSyncLocalState(localFingerprintInput(), latestConfig);
    const hasPreHydratedChanges =
      preHydrated.hydratedChapterIds.size > 0 || preHydrated.hydratedMemoryBookIds.size > 0;
    // 远端这一轮改过书或云同步刚补齐章节/记忆时不走「本地没变」的捷径：那几本书要重新扫描并核对结构基准
    if (
      !activeDownload?.needsSchemaUpgrade &&
      !remoteTouchedBooks &&
      !hasPreHydratedChanges &&
      canSkipLocalSyncScan(localState, latestConfig)
    ) {
      return {
        status: 'done',
        result: await finalizeNoUploadNeeded(
          undefined,
          knownHashes,
          syncSnapshotTime,
          prefixMsg,
          onSuccess,
          restorableItems,
        ),
      };
    }
    let bundle: Awaited<ReturnType<typeof buildLocalSyncBundle>>;
    try {
      bundle = await buildLocalSyncBundle(latestConfig, localState, {
        incremental: canScanIncrementally(latestConfig, activeDownload, scanRecordsUsable),
        preHydratedChapterIds: preHydrated.hydratedChapterIds,
        allowLocalOnly,
      });
    } catch (error) {
      const errorMsg = errText(error, 'uploadUnknown');
      console.error('[useSyncExecutor] 构建本地同步快照失败:', errorMsg);
      onError(t('uploadFailed'), errorMsg);
      return { status: 'done', result: { success: false, restorableItems } };
    }
    const localHashes = manifestToHashes(bundle.localManifest);
    const shouldUpload =
      activeDownload?.needsSchemaUpgrade === true ||
      SyncDataService.hasLocalChangesByHash(localHashes, knownHashes);

    if (!shouldUpload) {
      return {
        status: 'done',
        result: await finalizeNoUploadNeeded(
          bundle,
          knownHashes,
          syncSnapshotTime,
          prefixMsg,
          onSuccess,
          restorableItems,
        ),
      };
    }
    logUploadDiffs(localHashes, knownHashes);
    return { status: 'upload', latestConfig, bundle, syncSnapshotTime };
  };

  /**
   * 阶段 4：伪 CAS 预检 + 首次或增量上传。
   */
  const runUploadStage = async (
    latestConfig: SyncConfig,
    bundle: Awaited<ReturnType<typeof buildLocalSyncBundle>>,
    syncSnapshotTime: number,
    activeDownload: DownloadResultActive | undefined,
    prefixMsg: (m: string) => string,
    options: SyncExecutorOptions,
    restorableItems: RestorableItem[],
    retriesRemaining: number,
  ): Promise<SyncExecutorResult | { retry: true }> => {
    // 迁移路径已从 downloadResult 中取到真实文件列表，直接沿用避免再 GET 一次
    const remoteFilesSnapshot: Record<string, unknown> = activeDownload
      ? (activeDownload.remoteFilesSnapshot ?? {})
      : {};
    const casResult = await runPseudoCasCheck(
      latestConfig,
      prefixMsg,
      options.onError,
      retriesRemaining,
    );
    if (casResult.status === 'abort') return { success: false, restorableItems };
    if (casResult.status === 'retry') {
      // 伪 CAS 检测到并发写入——重启循环（外层 while 会重新下载）
      return { retry: true };
    }

    settingsStore.updateSyncProgress({
      stage: 'uploading',
      message: prefixMsg(t('uploadingBooks', { count: booksStore.books.length })),
      current: UPLOAD_PHASE_START,
      total: OVERALL_TOTAL,
    });

    if (!latestConfig.syncParams.gistId) {
      return runFirstTimeUpload(
        latestConfig,
        bundle,
        syncSnapshotTime,
        prefixMsg,
        options,
        restorableItems,
      );
    }

    return runIncrementalUpload(
      { ...latestConfig, lastRemoteETag: casResult.etag ?? latestConfig.lastRemoteETag ?? '' },
      bundle,
      syncSnapshotTime,
      remoteFilesSnapshot,
      prefixMsg,
      options,
      restorableItems,
      casResult.etag ? casResult.verifiedAt : undefined,
    );
  };

  /**
   * 单轮同步迭代：执行阶段 1-4。
   * 返回 'retry' 表示伪 CAS 检测到并发写入需要重启循环；否则返回最终结果。
   */
  const runSyncIteration = async (
    options: SyncExecutorOptions,
    prefixMsg: (m: string) => string,
    restorableItems: RestorableItem[],
    retriesRemaining: number,
    report: SyncMergeReport,
  ): Promise<SyncExecutorResult | { retry: true }> => {
    const { onError, configOverride } = options;
    await ensureSyncStoresInitialized();
    const config = resolveConfig(configOverride);

    // ── 阶段 1：条件下载 + 解析 manifest ──
    const downloadOutcome = await runDownloadPhase(config, prefixMsg, onError);
    if (!downloadOutcome.ok) return { success: false, restorableItems: [] };
    const downloadResult = downloadOutcome.result;
    const activeDownload: DownloadResultActive | undefined = isActiveDownload(downloadResult)
      ? downloadResult
      : undefined;

    const blocker = downloadBlocker(activeDownload);
    if (blocker) {
      onError(t(blocker[0]), t(blocker[1]));
      return { success: false, restorableItems: [] };
    }

    if (activeDownload?.needsMigration) {
      const migrated = await runLegacyMigration(
        config,
        activeDownload,
        prefixMsg,
        options,
        restorableItems,
        report,
      );
      if (!migrated) return { success: false, restorableItems: [] };
    }

    // ── 阶段 2：应用 changedEntries ──
    // 远端改过的书先作废扫描记录，再应用远端数据
    const { scanRecordsUsable, remoteTouchedBooks } =
      await invalidateScansForRemoteChanges(activeDownload);
    if (activeDownload) {
      const applied = await runApplyPhase(activeDownload, prefixMsg, onError, report);
      if (!applied) return { success: false, restorableItems: [] };
    }

    // ── 阶段 3：计算本地 manifest，判断是否需要上传 ──
    const uploadPlan = await prepareLocalUploadStage(
      options,
      activeDownload,
      scanRecordsUsable,
      remoteTouchedBooks,
      prefixMsg,
      restorableItems,
    );
    if (uploadPlan.status === 'done') {
      return uploadPlan.result;
    }

    // ── 阶段 4：伪 CAS 预检 + 增量上传 ──
    return runUploadStage(
      uploadPlan.latestConfig,
      uploadPlan.bundle,
      uploadPlan.syncSnapshotTime,
      activeDownload,
      prefixMsg,
      options,
      restorableItems,
      retriesRemaining,
    );
  };

  const executeSync = async (options: SyncExecutorOptions): Promise<SyncExecutorResult> => {
    const { messagePrefix, onError } = options;
    const prefixMsg = (msg: string) => (messagePrefix ? `${messagePrefix}${msg}` : msg);

    const restorableItems: RestorableItem[] = [];
    const report: SyncMergeReport = { structureConflicts: [] };
    let retriesRemaining = MAX_CONCURRENT_WRITE_RETRIES;

    try {
      while (retriesRemaining > 0) {
        retriesRemaining -= 1;
        const outcome = await runSyncIteration(
          options,
          prefixMsg,
          restorableItems,
          retriesRemaining,
          report,
        );
        if ('retry' in outcome) continue; // 伪 CAS 触发重试
        return outcome;
      }

      // 超出重试预算
      onError(t('conflict'), t('concurrentWrites'));
      return { success: false, restorableItems };
    } finally {
      // 合并已写入本地，即使后续上传失败也要让用户知道哪些章节需要检查
      notifyStructureConflicts(report);
    }
  };

  /**
   * 强制推送：本地覆盖远端（严格镜像）
   *
   * 与 executeSync 的差异：
   *   - 不 apply 远端数据到本地（仅取 remoteFilesSnapshot）
   *   - 不做 pseudo-CAS（用户已显式选择覆盖）
   *   - 清空内存中的 knownRemoteHashes/Entries，使 uploadToGistIncremental 将所有本地条目
   *     视为"新增/修改"；远端独有的条目（不在本地 manifest 中）会被 PATCH 删除，实现严格镜像
   *   - 成功后自动关闭 forceSyncMode；失败后保留 active=true 并写入 lastFailedAt
   *
   * 首次同步（无 gistId）会被判定为"无可覆盖远端"，退化为 executeSync 首次上传路径，
   * 并强制重置 forceSyncMode。
   */
  const readForceRemote = async (config: SyncConfig, prefixMsg: (message: string) => string) => {
    let remoteBooks: Novel[] = [];
    // 绕过 If-None-Match：强制推送时总是需要最新的远端文件清单用于删除对比
    const { lastRemoteETag: _discarded, ...configWithoutETag } = config;
    void _discarded;
    const forceFetchConfig: SyncConfig = {
      ...configWithoutETag,
      knownRemoteHashes: {},
      knownRemoteEntries: {},
    };
    const downloadResult = await gistSyncService.downloadFromGistWithManifest(
      forceFetchConfig,
      makeDownloadProgressHandler(prefixMsg),
    );
    if (downloadResult.skipped) {
      throw new LocalizedError(
        'FORCE_REMOTE_UNAVAILABLE',
        'syncUi.executor.forceRemoteUnavailable',
      );
    } else {
      if (downloadResult.schemaVersionTooNew)
        throw new UnsupportedManifestVersionError(downloadResult.manifest?.schemaVersion ?? 0);
      if (downloadResult.failedEntryKeys?.length)
        throw new LocalizedError(
          'FORCE_REMOTE_UNREADABLE',
          'syncUi.executor.forceRemoteUnreadable',
        );
      if (downloadResult.needsMigration) {
        const legacy = await gistSyncService.downloadFromGist(forceFetchConfig);
        if (!legacy.success || !legacy.data)
          throw legacy.error
            ? new Error(legacy.error)
            : new LocalizedError(
                'FORCE_REMOTE_UNREADABLE',
                'syncUi.executor.forceRemoteUnreadable',
              );
        remoteBooks = legacy.data.novels ?? [];
      } else {
        remoteBooks = Object.values(downloadResult.changedEntries).flatMap((entry) =>
          entry.kind === 'novel' ? [entry.value] : [],
        );
      }
      const remoteFilesSnapshot = downloadResult.remoteFilesSnapshot ?? {};
      const remoteETag = downloadResult.remoteETag ?? '';
      return { remoteFilesSnapshot, remoteETag, remoteBooks };
    }
  };

  const executeForceSync = async (options: SyncExecutorOptions): Promise<SyncExecutorResult> => {
    const { messagePrefix, onError, onSuccess, configOverride } = options;
    const prefixMsg = (msg: string) => (messagePrefix ? `${messagePrefix}${msg}` : msg);
    await ensureSyncStoresInitialized();
    const config = resolveConfig(configOverride);
    const operationId = config.forceSyncMode?.operationId ?? v4();

    const markFailure = async () => {
      try {
        await settingsStore.updateForceSyncMode(
          { active: true, lastFailedAt: Date.now() },
          operationId,
        );
      } catch (e) {
        console.error('[useSyncExecutor] 写入 forceSyncMode 失败状态出错:', e);
      }
    };

    // 首次同步（无 gistId）——没有远端可覆盖，走普通首次上传
    if (!config.syncParams.gistId) {
      const fallback = await executeSync(options);
      try {
        await settingsStore.updateForceSyncMode({ active: false });
      } catch (e) {
        console.error('[useSyncExecutor] 重置 forceSyncMode 失败:', e);
      }
      if (fallback.success && onSuccess) {
        onSuccess(t('syncDone'), t('normalFallback'));
      }
      return fallback;
    }
    try {
      await settingsStore.updateForceSyncMode({ active: true, operationId });
    } catch (error) {
      onError(t('forceFailed'), errText(error, 'forceStateUnsaved'));
      return { success: false, restorableItems: [] };
    }

    // ── 阶段 1：获取远端文件清单（不 apply）──
    settingsStore.updateSyncProgress({
      stage: 'downloading',
      message: prefixMsg(t('fetchingFileList')),
      current: 0,
      total: OVERALL_TOTAL,
    });

    let remoteFilesSnapshot: Record<string, unknown> = {};
    let remoteETag = '';
    let remoteBooks: Novel[] = [];
    try {
      const remote = await readForceRemote(config, prefixMsg);
      remoteFilesSnapshot = remote.remoteFilesSnapshot;
      remoteETag = remote.remoteETag;
      remoteBooks = remote.remoteBooks;
    } catch (error) {
      const errorMsg = errText(error, 'fileListFailed');
      console.error('[useSyncExecutor] 强制推送 阶段 1 失败:', errorMsg);
      await markFailure();
      onError(t('forceFailed'), errorMsg);
      return { success: false, restorableItems: [] };
    }

    // ── 阶段 2：构建本地 bundle ──
    settingsStore.updateSyncProgress({
      stage: 'preparing',
      message: prefixMsg(t('preparingLocal')),
      current: APPLY_PHASE_END,
      total: OVERALL_TOTAL,
    });

    // 快照时刻取在 bundle 构建之前（与 executeSync 同语义，见 persistUploadState）
    const syncSnapshotTime = Date.now();
    let bundle: Awaited<ReturnType<typeof buildLocalSyncBundle>>;
    try {
      const hydrationOutcome = await hydrateCloudForGistUpload(
        toRaw(booksStore.books),
        options.onIncompleteCloudData,
      );
      if (hydrationOutcome.status === 'cancelled') {
        settingsStore.resetSyncProgress();
        return { success: false, restorableItems: [] };
      }
      // 强制推送会改写书籍并整库覆盖远端：旧的扫描结果一律作废
      await invalidateBookScans();
      bundle = await buildLocalSyncBundle(config, undefined, {
        keepSerialized: false,
        preHydratedChapterIds: hydrationOutcome.result.hydratedChapterIds,
        allowLocalOnly: hydrationOutcome.allowLocalOnly,
      });
      const prepared = await BookService.prepareForceBooks(
        bundle.novelsWithContent,
        remoteBooks,
        `${operationId}:${config.syncParams.gistId}`,
      );
      bundle.novelsWithContent = prepared;
      // 载荷需要全部正文，但放回 Pinia 只保留元数据：正文按需从 chapter-contents 读取
      const byId = new Map(prepared.map((book) => [book.id, withoutChapterContent(book)]));
      booksStore.books = booksStore.books.map((book) => byId.get(book.id) ?? book);
    } catch (error) {
      await markFailure();
      onError(t('forceFailed'), errText(error, 'forcePrepareFailed'));
      return { success: false, restorableItems: [] };
    }
    const {
      appSettingsForSync,
      aiModelsForSync,
      coverHistoryForSync,
      novelsWithContent,
      memoriesByBook,
      memoryTombstonesByBook,
      tombstones,
    } = bundle;

    // ── 阶段 3：上传（清空 known 状态，跳过 pseudo-CAS）──
    settingsStore.updateSyncProgress({
      stage: 'uploading',
      message: prefixMsg(t('forcePushing', { count: booksStore.books.length })),
      current: UPLOAD_PHASE_START,
      total: OVERALL_TOTAL,
    });

    // 构造 effectiveConfig：清空 knownRemoteHashes/Entries，让 uploadToGistIncremental
    // 将所有本地 manifest 条目视为新增/修改，远端独有条目视为需删除
    const effectiveConfig: SyncConfig = {
      ...config,
      knownRemoteHashes: {},
      knownRemoteEntries: {},
    };

    try {
      const uploadResult = await gistSyncService.uploadToGistIncremental(
        effectiveConfig,
        {
          appSettings: appSettingsForSync,
          aiModels: aiModelsForSync,
          coverHistory: coverHistoryForSync,
          novels: novelsWithContent,
          memoriesByBook,
          memoryTombstonesByBook,
          tombstones,
        },
        remoteFilesSnapshot as Parameters<typeof gistSyncService.uploadToGistIncremental>[2],
        makeUploadProgressHandler(prefixMsg),
        { skipConcurrencyCheck: true },
      );

      // 持久化新的远端状态（失败不影响推送成功判定）
      beginFinalizing(prefixMsg);
      await persistUploadState(uploadResult, syncSnapshotTime);
      await recordSyncedStructureBaselines(bundle, manifestToHashes(uploadResult.manifest));

      // 关闭强制模式 —— 即使上面的状态持久化失败，推送本身已经成功，不应把用户困在强制模式里
      try {
        await settingsStore.updateForceSyncMode({ active: false }, operationId);
      } catch (error) {
        console.error('[useSyncExecutor] 重置 forceSyncMode 失败:', error);
      }

      settingsStore.updateSyncProgress({
        stage: 'finalizing',
        message: prefixMsg(t('forceDone')),
        current: OVERALL_TOTAL,
        total: OVERALL_TOTAL,
      });

      if (onSuccess) onSuccess(t('forceDone'), t('forceOverwritten'));
      // 避免未使用变量警告：remoteETag 仅作日志留痕
      if (remoteETag) {
        console.info('[useSyncExecutor] 强制推送替换 ETag:', remoteETag);
      }
      return { success: true, restorableItems: [] };
    } catch (error) {
      const errorMsg = errText(error, 'uploadUnknown');
      console.error('[useSyncExecutor] 强制推送上传失败:', errorMsg);
      await markFailure();
      onError(t('forceFailed'), errorMsg);
      return { success: false, restorableItems: [] };
    }
  };

  return {
    executeSync,
    executeForceSync,
  };
}
