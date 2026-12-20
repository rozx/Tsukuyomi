import { defineStore, acceptHMRUpdate } from 'pinia';
import {
  DEFAULT_CLOUD_API_ENDPOINT,
  DEFAULT_CLOUD_SYNC_INTERVAL_MS,
  DEFAULT_PBKDF2_ITERATIONS,
  cloudBookKey,
  cloudChapterKey,
  cloudIncompleteBookKey,
  type CloudAuthSessionResponse,
  type CloudLocalIncompleteBookState,
  type CloudPlatform,
  type CloudSessionInfo,
  type CloudSyncPersistedAccount,
  type CloudTurnstileConfig,
} from 'src/models/cloud-sync';
import type { AppLocale } from 'src/models/locale';
import type { Novel, Paragraph } from 'src/models/novel';
import { CloudApiClient, CloudApiError } from 'src/services/cloud/cloud-api-client';
import { registerCloudChapterLoaderHook } from 'src/services/cloud/cloud-chapter-hook';
import {
  base64ToBytes,
  bytesToBase64,
  deriveMasterKey,
  generateRecoveryKey,
  generateVaultKey,
  importNonExtractableVaultKey,
  parseRecoveryKey,
  randomCryptoBytes,
  splitMasterKey,
  splitRecoveryKey,
  unwrapVaultKey,
  wrapVaultKey,
  type CloudVaultKey,
} from 'src/services/cloud/cloud-crypto';
import { CloudDeviceKeyService } from 'src/services/cloud/cloud-device-key';
import { registerCloudBookDeleteHook } from 'src/services/cloud/cloud-delete-hook';
import { formatCloudError, type CloudErrorContext } from 'src/services/cloud/cloud-error-format';
import { assertStrongMasterPassword } from 'src/services/cloud/cloud-password';
import {
  CloudSyncEngine,
  CloudSyncSessionInvalidatedError,
  type CloudLocalDataAdapter,
} from 'src/services/cloud/cloud-sync-engine';
import { CloudVaultMetaService } from 'src/services/cloud/cloud-vault-meta';
import { BookService } from 'src/services/book-service';
import { ChapterContentService } from 'src/services/chapter-content-service';
import { MemoryService } from 'src/services/memory-service';
import { useAIModelsStore } from 'src/stores/ai-models';
import { useBooksStore } from 'src/stores/books';
import { useContextStore } from 'src/stores/context';
import { useCoverHistoryStore } from 'src/stores/cover-history';
import { useSettingsStore } from 'src/stores/settings';
import { LocalizedError } from 'src/utils/localized-error';

function formatStoreError(err: unknown, context: CloudErrorContext): string {
  const locale = useSettingsStore().uiLocale;
  return formatCloudError(err, locale, context);
}

// 解包后的 DEK（常规会话以不可导出 CryptoKey 持有）、短期 Access Token 及其过期元数据、会话代际与共享 API 客户端存于模块内存闭包中
let memoryVaultKey: CloudVaultKey | null = null;
let memoryAccessToken: string | null = null;
let memoryAccessTokenExpiresAt: number | null = null;
let memoryAccessTokenTtlMs: number | null = null;
let kdfIterationsOverride: number | null = null;
let sessionGeneration = 0;
let inFlightInitialize: Promise<void> | null = null;
let sharedSessionClient: { key: string; client: CloudApiClient } | null = null;
let sessionAbortController = new AbortController();
const hydratedMemoryBookIds = new Set<string>();
const inFlightMemoryHydrations = new Map<string, Promise<number>>();
const knownAbsentChapterKeys = new Set<string>();
const inFlightChapterFetches = new Map<string, Promise<Paragraph[] | undefined>>();

function clearMemoryAccessToken(): void {
  memoryAccessToken = null;
  memoryAccessTokenExpiresAt = null;
  memoryAccessTokenTtlMs = null;
}

function setMemoryAccessTokenFromIssued(
  token: string,
  expiresInSeconds?: number,
  issuedAtMs: number = Date.now(),
): void {
  memoryAccessToken = token;
  if (typeof expiresInSeconds === 'number' && Number.isFinite(expiresInSeconds)) {
    const ttlMs = Math.max(0, expiresInSeconds * 1000);
    memoryAccessTokenTtlMs = ttlMs;
    memoryAccessTokenExpiresAt = issuedAtMs + ttlMs;
  } else {
    memoryAccessTokenExpiresAt = null;
    memoryAccessTokenTtlMs = null;
  }
}

function buildPersistedAccountFromSession(
  session: CloudAuthSessionResponse,
  previousAccount: CloudSyncPersistedAccount | null,
  useCookie: boolean,
  rememberDeviceUnlock: boolean,
): CloudSyncPersistedAccount {
  const prevSameUser =
    previousAccount !== null && previousAccount.userId === session.user.id ? previousAccount : null;
  return {
    key: 'account',
    email: session.user.email,
    userId: session.user.id,
    sessionId: session.sessionId,
    enabled: true,
    useCookie,
    ...(session.refreshToken ? { refreshToken: session.refreshToken } : {}),
    lastSyncedSeq: prevSameUser?.lastSyncedSeq ?? 0,
    lastSyncTime: prevSameUser?.lastSyncTime ?? 0,
    syncInterval: prevSameUser?.syncInterval ?? DEFAULT_CLOUD_SYNC_INTERVAL_MS,
    ...(prevSameUser?.syncApiKeys !== undefined ? { syncApiKeys: prevSameUser.syncApiKeys } : {}),
    ...(prevSameUser?.syncApiKeysUpdatedAt !== undefined
      ? { syncApiKeysUpdatedAt: prevSameUser.syncApiKeysUpdatedAt }
      : {}),
    rememberDeviceUnlock,
    planId: session.user.planId,
    planName: session.user.planId,
    quotaBytes: session.user.quotaBytes,
    storageUsedBytes: session.user.storageUsedBytes,
    storageDriver: previousAccount?.storageDriver ?? 'durable-object',
    storageWritePaused: false,
    vaultCrypto: session.vaultCrypto,
  };
}

function resetMemoryHydrationState(): void {
  hydratedMemoryBookIds.clear();
  inFlightMemoryHydrations.clear();
}

function resetChapterFetchState(): void {
  knownAbsentChapterKeys.clear();
  inFlightChapterFetches.clear();
}

function resetSharedClient(): void {
  sessionAbortController.abort();
  sessionAbortController = new AbortController();
  sharedSessionClient = null;
  resetMemoryHydrationState();
  resetChapterFetchState();
}

function detectPlatform(): CloudPlatform {
  if (typeof window !== 'undefined' && 'electronAPI' in window) {
    return 'electron';
  }
  return 'web';
}

function effectiveKdfIterations(): number {
  return kdfIterationsOverride ?? DEFAULT_PBKDF2_ITERATIONS;
}

async function deriveAndWrapMasterKey(
  masterPassword: string,
  vaultKey: Uint8Array,
): Promise<{
  iterations: number;
  kdfSalt: string;
  authKeyBase64: string;
  wrappedVaultKey: string;
}> {
  const iterations = effectiveKdfIterations();
  const saltBytes = randomCryptoBytes(16);
  const masterKey = await deriveMasterKey(
    masterPassword,
    'pbkdf2-sha256',
    { iterations },
    saltBytes,
  );
  const { authKeyBase64, wrappingKey } = await splitMasterKey(masterKey);
  const wrappedVaultKey = await wrapVaultKey(vaultKey, wrappingKey);
  return {
    iterations,
    kdfSalt: bytesToBase64(saltBytes),
    authKeyBase64,
    wrappedVaultKey,
  };
}

async function withZeroedBytes<T>(bytes: Uint8Array, task: () => Promise<T>): Promise<T> {
  try {
    return await task();
  } finally {
    bytes.fill(0);
  }
}

let busyActionSeq = 0;

async function runBusyCloudAction<T>(
  state: { isBusy: boolean; lastError: string | null },
  task: () => Promise<T>,
  errorContext: CloudErrorContext = 'auth',
): Promise<T> {
  const busyToken = ++busyActionSeq;
  state.isBusy = true;
  state.lastError = null;
  try {
    return await task();
  } catch (err) {
    state.lastError = formatStoreError(err, errorContext);
    throw err;
  } finally {
    if (busyActionSeq === busyToken) {
      state.isBusy = false;
    }
  }
}

interface CloudStoreHost {
  account: CloudSyncPersistedAccount | null;
  chapterInvalidationTick: number;
  clearLocalSession(): Promise<void>;
  deleteBookRemote(bookId: string): Promise<void>;
  isChapterRemotePending(bookId: string, chapterId: string): Promise<boolean>;
  fetchChapterOnDemand(bookId: string, chapterId: string): Promise<Paragraph[] | undefined>;
}

function isSameSession(
  host: CloudStoreHost,
  expectedGen: number,
  expectedUserId: string | undefined,
): boolean {
  return (
    sessionGeneration === expectedGen &&
    host.account !== null &&
    host.account.userId === expectedUserId
  );
}

function buildLocalDataAdapter(host: CloudStoreHost): CloudLocalDataAdapter {
  const settingsStore = useSettingsStore();
  const aiModelsStore = useAIModelsStore();
  const coverHistoryStore = useCoverHistoryStore();
  const booksStore = useBooksStore();
  const contextStore = useContextStore();

  return {
    getSettings: () => settingsStore.settings,
    applySettings: async (next) => {
      await settingsStore.importSettings(next);
    },
    getAIModels: () => aiModelsStore.models,
    applyAIModels: async (models) => {
      await aiModelsStore.bulkImportModels(models);
    },
    getCoverHistory: () => coverHistoryStore.covers,
    applyCoverHistory: async (covers) => {
      await coverHistoryStore.replaceHistory(covers);
    },
    getBooks: () => booksStore.books,
    upsertBook: async (book) => {
      await booksStore.replaceBookSnapshot(book);
    },
    deleteBook: async (bookId) => {
      hydratedMemoryBookIds.delete(bookId);
      if (booksStore.getBookById(bookId)) {
        await booksStore.deleteBook(bookId, { skipCloudSync: true });
      }
      const memories = await MemoryService.getAllBookMemories(bookId);
      for (const mem of memories) {
        try {
          await MemoryService.deleteMemory(bookId, mem.id, { skipCloudTombstone: true });
        } catch {
          // 远端级联删除对应的记忆在本地可能已被清理
        }
      }
    },
    loadChapterContent: (_bookId, chapterId) => ChapterContentService.loadChapterContent(chapterId),
    saveChapterContent: async (bookId, chapterId, paragraphs) => {
      await ChapterContentService.saveChapterContent(chapterId, paragraphs, { bookId });
      const forceAttach =
        contextStore.currentBookId === bookId && contextStore.currentChapterId === chapterId;
      booksStore.syncChapterContentInMemory(bookId, chapterId, paragraphs, { forceAttach });
    },
    deleteChapterContent: async (bookId, chapterId) => {
      await ChapterContentService.deleteChapterContent(chapterId, { bookId });
      booksStore.invalidateChapterContentInMemory(bookId, chapterId);
    },
    invalidateChapterCache: (bookId, chapterId) => {
      ChapterContentService.clearCache(chapterId);
      booksStore.invalidateChapterContentInMemory(bookId, chapterId);
      host.chapterInvalidationTick += 1;
    },
    getBookMemories: (bookId) => MemoryService.getAllBookMemories(bookId),
    upsertMemory: (memory) => MemoryService.upsertMemoryForSync(memory),
    deleteMemory: async (bookId, memoryId) => {
      try {
        await MemoryService.deleteMemory(bookId, memoryId, { skipCloudTombstone: true });
      } catch {
        // 远端墓碑对应的记忆在本地可能从未拉取，忽略不存在错误
      }
    },
  };
}

/**
 * 同一会话内复用单个 `CloudApiClient`，确保并发请求（如 syncNow 与 refreshAccountOverview）
 * 共享同一个 single-flight 令牌刷新 Promise，避免触发服务端 Refresh Token 复用检测。
 */
function getOrCreateCloudApiClient(host: CloudStoreHost): CloudApiClient {
  const baseUrl = DEFAULT_CLOUD_API_ENDPOINT;
  const userId = host.account?.userId ?? 'anon';
  const gen = sessionGeneration;
  const clientKey = `${gen}:${userId}:${baseUrl}`;

  if (sharedSessionClient && sharedSessionClient.key === clientKey) {
    return sharedSessionClient.client;
  }

  const client = new CloudApiClient({
    baseUrl,
    accessToken: memoryAccessToken,
    accessTokenExpiresAt: memoryAccessTokenExpiresAt,
    accessTokenTtlMs: memoryAccessTokenTtlMs,
    refreshToken: host.account?.refreshToken ?? null,
    useCookie: host.account?.useCookie ?? false,
    signal: sessionAbortController.signal,
    onSessionRefreshed: async (session, meta) => {
      if (!isSameSession(host, gen, host.account?.userId)) return;
      if (meta) {
        memoryAccessToken = session.accessToken;
        memoryAccessTokenExpiresAt = meta.accessTokenExpiresAt;
        memoryAccessTokenTtlMs = meta.accessTokenTtlMs;
      } else {
        setMemoryAccessTokenFromIssued(session.accessToken, session.accessTokenExpiresIn);
      }
      if (host.account) {
        host.account = {
          ...host.account,
          sessionId: session.sessionId,
          ...(session.refreshToken ? { refreshToken: session.refreshToken } : {}),
          planId: session.user.planId,
          quotaBytes: session.user.quotaBytes,
          storageUsedBytes: session.user.storageUsedBytes,
          ...(session.vaultCrypto ? { vaultCrypto: session.vaultCrypto } : {}),
        };
        await CloudVaultMetaService.saveAccount(host.account);
      }
    },
    onAuthInvalidated: async () => {
      if (sessionGeneration !== gen) return;
      await host.clearLocalSession();
    },
  });

  sharedSessionClient = { key: clientKey, client };
  return client;
}

function createCloudSyncEngine(host: CloudStoreHost): CloudSyncEngine {
  if (!host.account || !memoryVaultKey) {
    throw new LocalizedError('CLOUD_VAULT_LOCKED', 'syncUi.cloud.errors.vaultLocked');
  }
  const gen = sessionGeneration;
  const uid = host.account.userId;
  return new CloudSyncEngine({
    api: getOrCreateCloudApiClient(host),
    adapter: buildLocalDataAdapter(host),
    userId: uid,
    vaultKey: memoryVaultKey,
    isSessionActive: () => isSameSession(host, gen, uid) && memoryVaultKey !== null,
    getSyncPolicy: () => ({
      syncApiKeys: host.account?.syncApiKeys !== false,
      updatedAt: host.account?.syncApiKeysUpdatedAt ?? 0,
    }),
    onSyncPolicyUpdated: async (policy) => {
      if (!isSameSession(host, gen, uid) || !host.account) return;
      host.account = {
        ...host.account,
        syncApiKeys: policy.syncApiKeys,
        syncApiKeysUpdatedAt: policy.updatedAt,
      };
      await CloudVaultMetaService.saveAccount(host.account);
    },
    knownAbsentChapterKeys,
  });
}

async function fetchAndTrackBookMemories(
  host: CloudStoreHost,
  bookId: string,
  gen: number,
  uid: string,
): Promise<number> {
  try {
    const count = await createCloudSyncEngine(host).fetchBookMemories(bookId);
    if (isSameSession(host, gen, uid)) {
      hydratedMemoryBookIds.add(bookId);
    }
    return count;
  } catch (err) {
    if (err instanceof CloudSyncSessionInvalidatedError || !isSameSession(host, gen, uid)) {
      return 0;
    }
    throw err;
  }
}

function bindCloudHooksForHost(host: CloudStoreHost): void {
  registerCloudBookDeleteHook(async (bookId) => {
    if (!host.account || !memoryVaultKey) return;
    await host.deleteBookRemote(bookId);
  });
  registerCloudChapterLoaderHook({
    isChapterRemotePending: (bookId, chapterId) => host.isChapterRemotePending(bookId, chapterId),
    fetchChapterOnDemand: (bookId, chapterId) => host.fetchChapterOnDemand(bookId, chapterId),
  });
}

function unbindCloudHooks(): void {
  registerCloudBookDeleteHook(null);
  registerCloudChapterLoaderHook(null);
}

/** N 选 1 互斥：云账号认证或解锁后确保设备激活方式为 cloud 且停用 Gist。 */
async function activateCloudProviderInSettings(): Promise<void> {
  const settingsStore = useSettingsStore();
  if (settingsStore.gistSync.enabled) {
    await settingsStore.setGistSyncEnabled(false);
  }
  if (settingsStore.settings.syncProvider !== 'cloud') {
    await settingsStore.setSyncProvider('cloud');
  }
}

type ExportMetaSnapshot = {
  version: number;
  deletedLocally: boolean;
  memoriesHydrated?: boolean;
  remoteNeedsFetch: boolean;
};

type IncompleteBookMap = ReadonlyMap<string, CloudLocalIncompleteBookState>;

function bookNeedsMemoryHydration(
  bookId: string,
  metaMap: ReadonlyMap<string, ExportMetaSnapshot>,
  incompleteMap: IncompleteBookMap,
): boolean {
  if (incompleteMap.get(bookId)?.memoriesMissing) return true;
  const bookMeta = metaMap.get(cloudBookKey(bookId));
  return Boolean(bookMeta && !bookMeta.deletedLocally && bookMeta.memoriesHydrated === false);
}

async function collectChaptersNeedingCloudFetch(
  book: Novel,
  metaMap: ReadonlyMap<string, ExportMetaSnapshot>,
  incompleteMap: IncompleteBookMap,
  stopAtFirst = false,
): Promise<string[]> {
  const bookMeta = metaMap.get(cloudBookKey(book.id));
  const bookSyncedFromCloud = Boolean(bookMeta && bookMeta.version > 0 && !bookMeta.deletedLocally);
  const incompletePending = new Set(incompleteMap.get(book.id)?.pendingChapterIds ?? []);
  const chapterIds: string[] = [];
  for (const vol of book.volumes ?? []) {
    for (const ch of vol.chapters ?? []) {
      const chMeta = metaMap.get(cloudChapterKey(book.id, ch.id));
      if (chMeta?.remoteNeedsFetch || incompletePending.has(ch.id)) {
        chapterIds.push(ch.id);
        if (stopAtFirst) return chapterIds;
        continue;
      }
      if (!bookSyncedFromCloud) continue;
      const local = await ChapterContentService.loadChapterContent(ch.id);
      if (local === undefined) {
        chapterIds.push(ch.id);
        if (stopAtFirst) return chapterIds;
      }
    }
  }
  return chapterIds;
}

async function loadExportCompletenessMaps(): Promise<{
  metaMap: Map<string, ExportMetaSnapshot>;
  incompleteMap: Map<string, CloudLocalIncompleteBookState>;
}> {
  const [metaList, incompleteList] = await Promise.all([
    CloudVaultMetaService.listAllItems(),
    CloudVaultMetaService.listIncompleteBooks(),
  ]);
  return {
    metaMap: new Map(metaList.map((item) => [item.vaultKey, item])),
    incompleteMap: new Map(incompleteList.map((rec) => [rec.bookId, rec])),
  };
}

async function hasUncachedCloudDataForExport(
  books: Novel[],
  onlyIncompleteMarkers = false,
): Promise<boolean> {
  const { metaMap, incompleteMap } = await loadExportCompletenessMaps();
  const effectiveMetaMap = onlyIncompleteMarkers ? new Map<string, ExportMetaSnapshot>() : metaMap;
  for (const book of books) {
    if (bookNeedsMemoryHydration(book.id, effectiveMetaMap, incompleteMap)) return true;
    const missing = await collectChaptersNeedingCloudFetch(
      book,
      effectiveMetaMap,
      incompleteMap,
      true,
    );
    if (missing.length > 0) return true;
  }
  return false;
}

async function loadLocalBooksMapForLogout(): Promise<Map<string, Novel>> {
  const bookById = new Map<string, Novel>();
  try {
    const persisted = await BookService.getAllBooks();
    for (const book of persisted) {
      bookById.set(book.id, book);
    }
  } catch {
    // 忽略读取异常，回退到 Pinia 内存列表
  }
  try {
    const booksStore = useBooksStore();
    for (const book of booksStore.books) {
      bookById.set(book.id, book);
    }
  } catch {
    // Pinia 未就绪时忽略
  }
  return bookById;
}

async function collectPendingChaptersForBookLogout(
  bookId: string,
  book: Novel,
  bookMeta: { bookChapterIds?: string[] },
  metaMap: ReadonlyMap<
    string,
    { remoteNeedsFetch: boolean; kind: string; bookId: string | null; itemId: string }
  >,
): Promise<string[]> {
  const candidateIds = new Set<string>(bookMeta.bookChapterIds ?? []);
  for (const vol of book.volumes ?? []) {
    for (const ch of vol.chapters ?? []) {
      candidateIds.add(ch.id);
    }
  }
  for (const item of metaMap.values()) {
    if (item.kind === 'chapter' && item.bookId === bookId && item.remoteNeedsFetch) {
      candidateIds.add(item.itemId);
    }
  }
  const pending: string[] = [];
  for (const chId of candidateIds) {
    const chMeta = metaMap.get(cloudChapterKey(bookId, chId));
    if (
      chMeta?.remoteNeedsFetch ||
      (await ChapterContentService.loadChapterContent(chId)) === undefined
    ) {
      pending.push(chId);
    }
  }
  return pending;
}

type PendingIncompleteEntry = {
  ownerUserId?: string;
  memoriesMissing: boolean;
  pendingChapterIds: Set<string>;
};

function seedIncompleteEntriesFromExisting(
  existingIncomplete: CloudLocalIncompleteBookState[],
  bookById: ReadonlyMap<string, Novel>,
): { merged: Map<string, PendingIncompleteEntry>; obsoleteBookIds: string[] } {
  const merged = new Map<string, PendingIncompleteEntry>();
  const obsoleteBookIds: string[] = [];
  for (const rec of existingIncomplete) {
    if (!bookById.has(rec.bookId)) {
      obsoleteBookIds.push(rec.bookId);
      continue;
    }
    merged.set(rec.bookId, {
      ...(rec.ownerUserId ? { ownerUserId: rec.ownerUserId } : {}),
      memoriesMissing: rec.memoriesMissing,
      pendingChapterIds: new Set(rec.pendingChapterIds),
    });
  }
  return { merged, obsoleteBookIds };
}

function buildIncompleteRecordsToPersist(
  merged: ReadonlyMap<string, PendingIncompleteEntry>,
  obsoleteBookIds: string[],
): { toPut: CloudLocalIncompleteBookState[]; toDelete: string[] } {
  const now = Date.now();
  const toPut: CloudLocalIncompleteBookState[] = [];
  const toDelete = [...obsoleteBookIds];
  for (const [bookId, entry] of merged.entries()) {
    if (!entry.memoriesMissing && entry.pendingChapterIds.size === 0) {
      toDelete.push(bookId);
      continue;
    }
    toPut.push({
      key: cloudIncompleteBookKey(bookId),
      bookId,
      ...(entry.ownerUserId ? { ownerUserId: entry.ownerUserId } : {}),
      memoriesMissing: entry.memoriesMissing,
      pendingChapterIds: [...entry.pendingChapterIds],
      updatedAt: now,
    });
  }
  return { toPut, toDelete };
}

/**
 * 登出或清理云会话前，把仍停留在本地书库中、但章节正文尚未缓存/已失效或历史记忆尚未预热的书籍
 * 单独快照为 `incomplete:<bookId>`（附带原账号 `ownerUserId`），避免清理 `account` 和 `item:*` 后离线导出、
 * 切换其他账号或 Gist 上传将缺失数据静默当作空内容输出。
 */
async function snapshotIncompleteBooksBeforeClear(ownerUserId?: string): Promise<void> {
  const [metaList, existingIncomplete, bookById] = await Promise.all([
    CloudVaultMetaService.listAllItems(),
    CloudVaultMetaService.listIncompleteBooks(),
    loadLocalBooksMapForLogout(),
  ]);
  const metaMap = new Map(metaList.map((item) => [item.vaultKey, item]));
  const { merged, obsoleteBookIds } = seedIncompleteEntriesFromExisting(
    existingIncomplete,
    bookById,
  );

  for (const item of metaList) {
    if (item.kind !== 'book' || item.version <= 0 || item.deletedLocally) continue;
    const book = bookById.get(item.itemId);
    if (!book) continue;
    const pending = await collectPendingChaptersForBookLogout(item.itemId, book, item, metaMap);
    const memoriesMissing = item.memoriesHydrated === false;
    if (!memoriesMissing && pending.length === 0) continue;
    const current = merged.get(item.itemId) ?? {
      ...(ownerUserId ? { ownerUserId } : {}),
      memoriesMissing: false,
      pendingChapterIds: new Set<string>(),
    };
    if (!current.ownerUserId && ownerUserId) {
      current.ownerUserId = ownerUserId;
    }
    current.memoriesMissing = current.memoriesMissing || memoriesMissing;
    for (const chId of pending) {
      current.pendingChapterIds.add(chId);
    }
    merged.set(item.itemId, current);
  }

  const { toPut, toDelete } = buildIncompleteRecordsToPersist(merged, obsoleteBookIds);
  await CloudVaultMetaService.putIncompleteBooks(toPut);
  await CloudVaultMetaService.deleteIncompleteBooks(toDelete);
}

async function hydrateCloudBookForExport(
  host: CloudStoreHost,
  engine: CloudSyncEngine,
  book: Novel,
  metaMap: ReadonlyMap<string, ExportMetaSnapshot>,
  incompleteMap: IncompleteBookMap,
  gen: number,
  uid: string,
): Promise<{ hydratedChapterIds: string[]; hydratedMemories: boolean }> {
  const assertStillActive = () => {
    if (!isSameSession(host, gen, uid) || !memoryVaultKey) {
      throw new Error('云端密文库会话已锁定或退出，无法补齐完整备份数据');
    }
  };
  assertStillActive();

  const incompleteRec = incompleteMap.get(book.id);
  if (incompleteRec?.ownerUserId && incompleteRec.ownerUserId !== uid) {
    throw new Error(
      `书籍「${book.title}」的未缓存章节或历史记忆属于其他 Tsukuyomi Cloud 账号，当前登录账号无法补齐；请切换回原云同步账号并解锁后再继续导出或同步`,
    );
  }

  let hydratedMemories = false;
  if (bookNeedsMemoryHydration(book.id, metaMap, incompleteMap)) {
    await engine.fetchBookMemories(book.id);
    assertStillActive();
    hydratedMemoryBookIds.add(book.id);
    hydratedMemories = true;
  }
  const chapterIds = await collectChaptersNeedingCloudFetch(book, metaMap, incompleteMap);
  const hydratedChapterIds: string[] = [];
  for (const chapterId of chapterIds) {
    assertStillActive();
    const fetched = await engine.fetchChapterOnDemand(book.id, chapterId, { forceRemote: true });
    assertStillActive();
    if (fetched === undefined) {
      throw new Error(
        `未能从云端获取书籍「${book.title}」的章节正文（${chapterId}），为避免生成残缺备份或覆盖远端数据已中止操作`,
      );
    }
    hydratedChapterIds.push(chapterId);
  }
  if (incompleteRec) {
    await CloudVaultMetaService.deleteIncompleteBooks([book.id]);
  }
  return { hydratedChapterIds, hydratedMemories };
}

async function deriveCurrentAuthKey(
  vaultCrypto: CloudSyncPersistedAccount['vaultCrypto'],
  currentMasterPassword: string,
): Promise<string> {
  const { kdfAlg, kdfParams, kdfSalt } = vaultCrypto;
  const masterKey = await deriveMasterKey(
    currentMasterPassword,
    kdfAlg,
    kdfParams,
    base64ToBytes(kdfSalt),
  );
  const { authKeyBase64 } = await splitMasterKey(masterKey);
  return authKeyBase64;
}

function parseTurnstileConfig(turnstile: CloudTurnstileConfig | undefined): CloudTurnstileConfig {
  const siteKey = turnstile?.siteKey ?? null;
  return { enabled: Boolean(turnstile?.enabled && siteKey), siteKey };
}

type CloudSyncExclusiveHost = CloudStoreHost & {
  isSyncing: boolean;
  lastError: string | null;
};

async function runExclusiveVaultTask<T>(
  host: CloudSyncExclusiveHost,
  emptyResult: T,
  task: (ctx: { engine: CloudSyncEngine; gen: number; uid: string }) => Promise<T>,
): Promise<T> {
  if (!host.account || !memoryVaultKey) {
    throw new LocalizedError('CLOUD_VAULT_LOCKED', 'syncUi.cloud.errors.vaultLocked');
  }
  if (host.isSyncing) {
    throw new LocalizedError('CLOUD_SYNC_IN_PROGRESS', 'syncUi.cloud.errors.syncInProgress');
  }
  const gen = sessionGeneration;
  const uid = host.account.userId;
  host.isSyncing = true;
  host.lastError = null;
  try {
    const engine = createCloudSyncEngine(host);
    return await task({ engine, gen, uid });
  } catch (err) {
    if (err instanceof CloudSyncSessionInvalidatedError || !isSameSession(host, gen, uid)) {
      return emptyResult;
    }
    if (
      err instanceof CloudApiError &&
      err.code === 'GLOBAL_STORAGE_LIMIT_REACHED' &&
      host.account
    ) {
      host.account = { ...host.account, storageWritePaused: true };
      await CloudVaultMetaService.saveAccount(host.account);
    }
    host.lastError = formatStoreError(err, 'sync');
    throw err;
  } finally {
    if (sessionGeneration === gen) {
      host.isSyncing = false;
    }
  }
}

type CloudPasswordActionHost = CloudSyncExclusiveHost & {
  isBusy: boolean;
};

async function runPasswordConfirmedCloudAction<T>(
  host: CloudPasswordActionHost,
  currentMasterPassword: string,
  abortedResult: T,
  task: (ctx: {
    api: CloudApiClient;
    currentAuthKey: string;
    gen: number;
    uid: string;
  }) => Promise<T>,
): Promise<T> {
  if (!host.account) {
    throw new LocalizedError('CLOUD_NOT_LOGGED_IN', 'syncUi.cloud.errors.notLoggedIn');
  }
  if (host.isSyncing || host.isBusy) {
    throw new LocalizedError('CLOUD_SYNC_IN_PROGRESS', 'syncUi.cloud.errors.syncInProgress');
  }
  const gen = sessionGeneration;
  const uid = host.account.userId;
  const busyToken = ++busyActionSeq;
  // 与 syncNow / purgeRemoteApiKeys / 自动同步共用 isSyncing 互斥锁，避免密码派生或破坏性操作期间并发回推快照
  host.isSyncing = true;
  host.isBusy = true;
  host.lastError = null;
  try {
    const currentAuthKey = await deriveCurrentAuthKey(
      host.account.vaultCrypto,
      currentMasterPassword,
    );
    if (!isSameSession(host, gen, uid) || !host.account) {
      return abortedResult;
    }
    const api = getOrCreateCloudApiClient(host);
    return await task({ api, currentAuthKey, gen, uid });
  } catch (err) {
    host.lastError = formatStoreError(err, 'auth');
    throw err;
  } finally {
    if (sessionGeneration === gen) {
      host.isSyncing = false;
    }
    if (busyActionSeq === busyToken) {
      host.isBusy = false;
    }
  }
}

export const useCloudSyncStore = defineStore('cloud-sync', {
  state: () => ({
    isInitialized: false,
    account: null as CloudSyncPersistedAccount | null,
    isUnlocked: false,
    isBusy: false,
    isSyncing: false,
    /** 后端 /v1/status 下发的 Turnstile 公开配置 */
    turnstileConfig: { enabled: false, siteKey: null } as CloudTurnstileConfig,
    turnstileStatusLoaded: false,
    /** 注册成功后仅驻留内存的一次性 Recovery Key，父组件横幅展示后由用户手动确认清除 */
    pendingRecoveryKey: null as string | null,
    /** 章节热缓存被远端增量同步失效时的响应式信号，驱动已打开章节重新按需加载 */
    chapterInvalidationTick: 0,
    /** 完成一次 bootstrap（冷启动或 resetRequired 回退）后的响应式信号，驱动已打开书籍预热历史记忆 */
    memoryBootstrapTick: 0,
    lastSyncSummary: null as {
      pulledCount: number;
      invalidatedChapters: number;
      pushedCount: number;
      syncedAt: number;
    } | null,
    sessions: [] as CloudSessionInfo[],
    lastError: null as string | null,
  }),

  getters: {
    isLoggedIn: (state) => state.account !== null,
    /** 是否将 API Key 随云同步上传（默认开启，仅影响 Cloud Sync，不影响 Gist Sync） */
    syncApiKeys: (state) => state.account?.syncApiKeys !== false,
    storageUsagePercent: (state) => {
      if (!state.account || state.account.quotaBytes <= 0) return 0;
      return Math.min(
        100,
        Math.round((state.account.storageUsedBytes / state.account.quotaBytes) * 100),
      );
    },
  },

  actions: {
    /** 测试辅助：允许单测降低 PBKDF2 迭代次数避免拖慢套件 */
    setKdfIterationsForTesting(iterations: number | null): void {
      kdfIterationsOverride = iterations;
    },

    /** 测试辅助：直接注入内存解锁态用于 UI/集成单测 */
    setUnlockedForTesting(
      vaultKey: CloudVaultKey | null,
      accessToken: string | null = null,
      accessTokenExpiresAt: number | null = null,
    ): void {
      sessionGeneration += 1;
      inFlightInitialize = null;
      resetSharedClient();
      memoryVaultKey = vaultKey;
      memoryAccessToken = accessToken;
      memoryAccessTokenExpiresAt = accessToken ? accessTokenExpiresAt : null;
      memoryAccessTokenTtlMs = null;
      this.isUnlocked = vaultKey !== null;
      if (vaultKey !== null) {
        bindCloudHooksForHost(this);
      } else {
        unbindCloudHooks();
      }
    },

    dismissPendingRecoveryKey(): void {
      this.pendingRecoveryKey = null;
    },

    async initialize(): Promise<void> {
      if (this.isInitialized) return;
      if (inFlightInitialize) {
        await inFlightInitialize;
        return;
      }
      const initGen = sessionGeneration;
      const task = (async () => {
        const saved = await CloudVaultMetaService.loadAccount();
        if (sessionGeneration !== initGen) return;
        if (saved) {
          this.account = saved;
        }
        if (
          memoryVaultKey === null &&
          this.account !== null &&
          this.account.enabled &&
          this.account.rememberDeviceUnlock !== false
        ) {
          const restoredKey = await CloudDeviceKeyService.load(this.account.userId);
          if (sessionGeneration !== initGen) return;
          if (restoredKey) {
            memoryVaultKey = restoredKey;
          }
        }
        this.isUnlocked = memoryVaultKey !== null && this.account !== null && this.account.enabled;
        if (this.isUnlocked) bindCloudHooksForHost(this);
        this.isInitialized = true;
      })().finally(() => {
        if (inFlightInitialize === task) {
          inFlightInitialize = null;
        }
      });
      inFlightInitialize = task;
      await task;
    },

    async setSyncInterval(intervalMs: number): Promise<void> {
      if (!this.account) return;
      const normalized = Number.isFinite(intervalMs) && intervalMs > 0 ? Math.floor(intervalMs) : 0;
      this.account = {
        ...this.account,
        syncInterval: normalized,
      };
      await CloudVaultMetaService.saveAccount(this.account);
    },

    async setRememberDeviceUnlock(remember: boolean): Promise<void> {
      if (!this.account) return;
      const gen = sessionGeneration;
      const uid = this.account.userId;
      this.account = {
        ...this.account,
        rememberDeviceUnlock: remember,
      };
      await CloudVaultMetaService.saveAccount(this.account);
      if (!isSameSession(this, gen, uid) || !this.account) return;
      if (remember && memoryVaultKey !== null) {
        await CloudDeviceKeyService.save(this.account.userId, memoryVaultKey);
      } else if (!remember) {
        await CloudDeviceKeyService.clear();
      }
    },

    /**
     * 切换至其他同步方式（`none` / `gist`）时安全停用 Tsukuyomi Cloud：
     * - 立即锁定内存密钥、清除本机持久化解锁密钥并注销云端按需加载/删书钩子
     * - 将本机尚未缓存的章节与未预热记忆快照至 `incomplete:<bookId>` 完整性保护标记
     * - 保留账号元数据、凭据与同步游标并将 `enabled` 置为 `false`，切回后只需主密码解锁
     */
    async deactivateForProviderSwitch(): Promise<{ hadUncachedCloudData: boolean }> {
      const ownerUserId =
        this.account?.userId ?? (await CloudVaultMetaService.loadAccount())?.userId;
      sessionGeneration += 1;
      inFlightInitialize = null;
      resetSharedClient();
      unbindCloudHooks();
      memoryVaultKey = null;
      clearMemoryAccessToken();
      this.isUnlocked = false;
      this.isSyncing = false;
      await CloudDeviceKeyService.clear();
      await snapshotIncompleteBooksBeforeClear(ownerUserId);
      const incomplete = await CloudVaultMetaService.listIncompleteBooks();
      if (this.account) {
        this.account = { ...this.account, enabled: false };
        await CloudVaultMetaService.saveAccount(this.account);
      }
      return { hadUncachedCloudData: incomplete.length > 0 };
    },

    /**
     * 切回 Tsukuyomi Cloud 时重新激活已有持久化账号（仍保持锁定态，待用户输入主密码解锁）。
     */
    async activateForProviderSwitch(): Promise<void> {
      if (!this.account && !this.isInitialized) {
        const saved = await CloudVaultMetaService.loadAccount();
        if (saved) {
          this.account = saved;
        }
        this.isInitialized = true;
      }
      if (this.account && !this.account.enabled) {
        this.account = { ...this.account, enabled: true };
        await CloudVaultMetaService.saveAccount(this.account);
      }
    },

    async fetchServerStatus(force = false): Promise<CloudTurnstileConfig> {
      if (!force && this.turnstileStatusLoaded) {
        return this.turnstileConfig;
      }
      try {
        const status = await getOrCreateCloudApiClient(this).getStatus();
        const next = parseTurnstileConfig(status.turnstile);
        this.turnstileConfig = next;
        this.turnstileStatusLoaded = true;
        return next;
      } catch {
        // 离线或瞬时故障时不缓存失败结果，允许后续重开面板或提交前重新探测恢复
        this.turnstileConfig = { enabled: false, siteKey: null };
        this.turnstileStatusLoaded = false;
        return this.turnstileConfig;
      }
    },

    async applyAuthSession(
      session: CloudAuthSessionResponse,
      vaultKey: Uint8Array,
      useCookie: boolean,
      rememberDeviceUnlock?: boolean,
      issuedAtMs: number = Date.now(),
    ): Promise<void> {
      const sameUser = this.account !== null && this.account.userId === session.user.id;
      const remember =
        rememberDeviceUnlock ?? (sameUser ? (this.account?.rememberDeviceUnlock ?? true) : true);
      sessionGeneration += 1;
      inFlightInitialize = null;
      const gen = sessionGeneration;
      resetSharedClient();
      const nonExtractableKey = await importNonExtractableVaultKey(vaultKey);
      if (sessionGeneration !== gen) return;
      memoryVaultKey = nonExtractableKey;
      setMemoryAccessTokenFromIssued(session.accessToken, session.accessTokenExpiresIn, issuedAtMs);
      const nextAccount = buildPersistedAccountFromSession(
        session,
        this.account,
        useCookie,
        remember,
      );
      this.account = nextAccount;
      this.isUnlocked = true;
      this.isInitialized = true;
      this.lastError = null;
      bindCloudHooksForHost(this);
      await CloudVaultMetaService.saveAccount(nextAccount);
      if (sessionGeneration !== gen) return;
      if (remember) {
        await CloudDeviceKeyService.save(session.user.id, vaultKey);
      } else {
        await CloudDeviceKeyService.clear();
      }
      if (sessionGeneration !== gen) return;
      await activateCloudProviderInSettings();
    },

    async sendOtp(
      email: string,
      purpose: 'register' | 'vault_reset',
      locale?: AppLocale,
      turnstileToken?: string,
    ) {
      const api = getOrCreateCloudApiClient(this);
      return api.sendOtp({
        email: email.trim(),
        purpose,
        ...(locale ? { locale } : {}),
        ...(turnstileToken ? { turnstileToken } : {}),
      });
    },

    async register(params: {
      email: string;
      otpCode: string;
      masterPassword: string;
      turnstileToken?: string;
      deviceName?: string;
      useCookie?: boolean;
      rememberDeviceUnlock?: boolean;
    }): Promise<{ recoveryKey: string }> {
      return runBusyCloudAction(this, async () => {
        assertStrongMasterPassword(params.masterPassword);
        const vaultKey = generateVaultKey();
        return withZeroedBytes(vaultKey, async () => {
          const wrapped = await deriveAndWrapMasterKey(params.masterPassword, vaultKey);

          const recovery = generateRecoveryKey();
          const { recoveryAuthKeyBase64, recoveryWrappingKey } = await splitRecoveryKey(
            recovery.rawBytes,
          );
          const recoveryWrappedVaultKey = await wrapVaultKey(vaultKey, recoveryWrappingKey);

          const useCookie = params.useCookie ?? false;
          const api = getOrCreateCloudApiClient(this);
          const requestStartedAt = Date.now();
          const session = await api.register({
            email: params.email.trim(),
            otpCode: params.otpCode.trim(),
            kdfAlg: 'pbkdf2-sha256',
            kdfParams: { iterations: wrapped.iterations },
            kdfSalt: wrapped.kdfSalt,
            authKey: wrapped.authKeyBase64,
            wrappedVaultKey: wrapped.wrappedVaultKey,
            recoveryAuthKey: recoveryAuthKeyBase64,
            recoveryWrappedVaultKey,
            ...(params.turnstileToken ? { turnstileToken: params.turnstileToken } : {}),
            ...(params.deviceName ? { deviceName: params.deviceName } : {}),
            platform: detectPlatform(),
            useCookie,
          });

          // 在切换登录态（会卸载注册表单子组件）前将一次性 Recovery Key 交给持久态 Store
          this.pendingRecoveryKey = recovery.formatted;
          await this.applyAuthSession(
            session,
            vaultKey,
            useCookie,
            params.rememberDeviceUnlock,
            requestStartedAt,
          );
          return { recoveryKey: recovery.formatted };
        });
      });
    },

    async login(params: {
      email: string;
      masterPassword: string;
      turnstileToken?: string;
      deviceName?: string;
      useCookie?: boolean;
      rememberDeviceUnlock?: boolean;
    }): Promise<void> {
      return runBusyCloudAction(this, async () => {
        const api = getOrCreateCloudApiClient(this);
        const kdf = await api.getKdfParams(params.email.trim());
        const masterKey = await deriveMasterKey(
          params.masterPassword,
          kdf.kdfAlg,
          kdf.kdfParams,
          base64ToBytes(kdf.kdfSalt),
        );
        const { authKeyBase64, wrappingKey } = await splitMasterKey(masterKey);

        const useCookie = params.useCookie ?? false;
        const requestStartedAt = Date.now();
        const session = await api.login({
          email: params.email.trim(),
          authKey: authKeyBase64,
          ...(params.turnstileToken ? { turnstileToken: params.turnstileToken } : {}),
          ...(params.deviceName ? { deviceName: params.deviceName } : {}),
          platform: detectPlatform(),
          useCookie,
        });

        const vaultKey = await unwrapVaultKey(session.vaultCrypto.wrappedVaultKey, wrappingKey);
        await withZeroedBytes(vaultKey, () =>
          this.applyAuthSession(
            session,
            vaultKey,
            useCookie,
            params.rememberDeviceUnlock,
            requestStartedAt,
          ),
        );
      });
    },

    /**
     * 主动锁定或未开启本机保持解锁时，凭主密码离线/本地解包缓存的 `wrappedVaultKey` 恢复内存 DEK。
     * 首次发起需要认证的云端请求时，共享 API 客户端会自动通过持久化 `refreshToken` 恢复 Access Token。
     */
    async unlockLocally(masterPassword: string, rememberDeviceUnlock?: boolean): Promise<void> {
      if (!this.account) {
        throw new LocalizedError('CLOUD_NOT_LOGGED_IN', 'syncUi.cloud.errors.notLoggedIn');
      }
      const gen = sessionGeneration;
      const uid = this.account.userId;
      const { kdfAlg, kdfParams, kdfSalt, wrappedVaultKey } = this.account.vaultCrypto;
      return runBusyCloudAction(
        this,
        async () => {
          const masterKey = await deriveMasterKey(
            masterPassword,
            kdfAlg,
            kdfParams,
            base64ToBytes(kdfSalt),
          );
          const { wrappingKey } = await splitMasterKey(masterKey);
          const rawVaultKey = await unwrapVaultKey(wrappedVaultKey, wrappingKey);
          await withZeroedBytes(rawVaultKey, async () => {
            const nonExtractableKey = await importNonExtractableVaultKey(rawVaultKey);
            if (!isSameSession(this, gen, uid) || !this.account) return;
            const remember = rememberDeviceUnlock ?? this.account.rememberDeviceUnlock ?? true;
            memoryVaultKey = nonExtractableKey;
            if (!this.account.enabled || this.account.rememberDeviceUnlock !== remember) {
              this.account = { ...this.account, enabled: true, rememberDeviceUnlock: remember };
              await CloudVaultMetaService.saveAccount(this.account);
            }
            if (!isSameSession(this, gen, uid) || !this.account) return;
            if (remember) {
              await CloudDeviceKeyService.save(this.account.userId, rawVaultKey);
            } else {
              await CloudDeviceKeyService.clear();
            }
            if (!isSameSession(this, gen, uid) || !this.account) return;
            this.isUnlocked = true;
            bindCloudHooksForHost(this);
            await activateCloudProviderInSettings();
          });
        },
        'unlock',
      );
    },

    lockVault(): void {
      sessionGeneration += 1;
      busyActionSeq += 1;
      inFlightInitialize = null;
      resetSharedClient();
      memoryVaultKey = null;
      this.isUnlocked = false;
      this.isSyncing = false;
      this.isBusy = false;
      this.lastError = null;
      unbindCloudHooks();
      void CloudDeviceKeyService.clear();
    },

    async changeMasterPassword(params: {
      currentMasterPassword: string;
      newMasterPassword: string;
      revokeOtherSessions?: boolean;
    }): Promise<void> {
      if (!this.account || !memoryVaultKey) {
        throw new LocalizedError('CLOUD_VAULT_LOCKED', 'syncUi.cloud.errors.vaultLocked');
      }
      const gen = sessionGeneration;
      const uid = this.account.userId;
      const { kdfAlg, kdfParams, kdfSalt, wrappedVaultKey } = this.account.vaultCrypto;
      return runBusyCloudAction(this, async () => {
        assertStrongMasterPassword(params.newMasterPassword);
        const oldMaster = await deriveMasterKey(
          params.currentMasterPassword,
          kdfAlg,
          kdfParams,
          base64ToBytes(kdfSalt),
        );
        const { authKeyBase64: currentAuthKey, wrappingKey: currentWrappingKey } =
          await splitMasterKey(oldMaster);
        const rawVaultKey = await unwrapVaultKey(wrappedVaultKey, currentWrappingKey);
        const wrapped = await withZeroedBytes(rawVaultKey, () =>
          deriveAndWrapMasterKey(params.newMasterPassword, rawVaultKey),
        );

        const api = getOrCreateCloudApiClient(this);
        const requestStartedAt = Date.now();
        const res = await api.changePassword({
          currentAuthKey,
          kdfAlg: 'pbkdf2-sha256',
          kdfParams: { iterations: wrapped.iterations },
          newKdfSalt: wrapped.kdfSalt,
          newAuthKey: wrapped.authKeyBase64,
          newWrappedVaultKey: wrapped.wrappedVaultKey,
          revokeOtherSessions: params.revokeOtherSessions ?? true,
        });

        if (!isSameSession(this, gen, uid) || !this.account) return;
        setMemoryAccessTokenFromIssued(res.accessToken, res.accessTokenExpiresIn, requestStartedAt);
        resetSharedClient();
        this.account = {
          ...this.account,
          vaultCrypto: {
            kdfAlg: 'pbkdf2-sha256',
            kdfParams: { iterations: wrapped.iterations },
            kdfSalt: wrapped.kdfSalt,
            wrappedVaultKey: wrapped.wrappedVaultKey,
            keyVersion: res.keyVersion,
          },
        };
        await CloudVaultMetaService.saveAccount(this.account);
      });
    },

    async recoverWithRecoveryKey(params: {
      email: string;
      recoveryKey: string;
      newMasterPassword: string;
      turnstileToken?: string;
      deviceName?: string;
      useCookie?: boolean;
      rememberDeviceUnlock?: boolean;
    }): Promise<void> {
      return runBusyCloudAction(this, async () => {
        assertStrongMasterPassword(params.newMasterPassword);
        const recBytes = parseRecoveryKey(params.recoveryKey);
        const { recoveryAuthKeyBase64, recoveryWrappingKey } = await splitRecoveryKey(recBytes);

        const api = getOrCreateCloudApiClient(this);
        const challenge = await api.verifyRecoveryKey({
          email: params.email.trim(),
          recoveryAuthKey: recoveryAuthKeyBase64,
          ...(params.turnstileToken ? { turnstileToken: params.turnstileToken } : {}),
        });

        const vaultKey = await unwrapVaultKey(
          challenge.recoveryWrappedVaultKey,
          recoveryWrappingKey,
        );
        await withZeroedBytes(vaultKey, async () => {
          const wrapped = await deriveAndWrapMasterKey(params.newMasterPassword, vaultKey);

          const useCookie = params.useCookie ?? false;
          const requestStartedAt = Date.now();
          const session = await api.completeRecovery({
            recoveryToken: challenge.recoveryToken,
            kdfAlg: 'pbkdf2-sha256',
            kdfParams: { iterations: wrapped.iterations },
            newKdfSalt: wrapped.kdfSalt,
            newAuthKey: wrapped.authKeyBase64,
            newWrappedVaultKey: wrapped.wrappedVaultKey,
            ...(params.deviceName ? { deviceName: params.deviceName } : {}),
            platform: detectPlatform(),
            useCookie,
          });

          await this.applyAuthSession(
            session,
            vaultKey,
            useCookie,
            params.rememberDeviceUnlock,
            requestStartedAt,
          );
        });
      });
    },

    async setSyncApiKeys(enabled: boolean): Promise<void> {
      if (!this.account) return;
      this.account = {
        ...this.account,
        syncApiKeys: enabled,
        syncApiKeysUpdatedAt: Date.now(),
      };
      await CloudVaultMetaService.saveAccount(this.account);
    },

    async purgeRemoteApiKeys(): Promise<{
      purged: boolean;
      latestSeq: number;
      storageUsedBytes?: number;
    }> {
      const empty = { purged: false, latestSeq: 0 };
      return runExclusiveVaultTask(this, empty, async ({ engine, gen, uid }) => {
        const res = await engine.purgeRemoteApiKeys();
        if (!isSameSession(this, gen, uid) || !this.account) {
          return empty;
        }
        const now = Date.now();
        this.account = {
          ...this.account,
          syncApiKeys: false,
          syncApiKeysUpdatedAt: this.account.syncApiKeysUpdatedAt ?? now,
          lastSyncTime: now,
          ...(res.storageUsedBytes !== undefined ? { storageUsedBytes: res.storageUsedBytes } : {}),
          storageWritePaused: false,
        };
        await CloudVaultMetaService.saveAccount(this.account);
        return res;
      });
    },

    async clearRemoteVault(currentMasterPassword: string): Promise<{ storageUsedBytes: number }> {
      return runPasswordConfirmedCloudAction(
        this,
        currentMasterPassword,
        { storageUsedBytes: 0 },
        async ({ api, currentAuthKey, gen, uid }) => {
          const res = await api.clearRemoteVault(currentAuthKey);
          if (!isSameSession(this, gen, uid) || !this.account) {
            return res;
          }
          // 在清空条目元数据前保留尚未缓存章节与未预热记忆的完整性保护标记
          await snapshotIncompleteBooksBeforeClear(uid);
          if (!isSameSession(this, gen, uid) || !this.account) {
            return res;
          }
          resetMemoryHydrationState();
          resetChapterFetchState();
          await CloudVaultMetaService.clearItemsOnly();
          if (!isSameSession(this, gen, uid) || !this.account) {
            return res;
          }
          this.account = {
            ...this.account,
            lastSyncedSeq: 0,
            lastSyncTime: 0,
            storageUsedBytes: res.storageUsedBytes,
            storageWritePaused: false,
          };
          this.lastSyncSummary = null;
          await CloudVaultMetaService.saveAccount(this.account);
          return res;
        },
      );
    },

    async deleteAccount(currentMasterPassword: string): Promise<void> {
      return runPasswordConfirmedCloudAction(
        this,
        currentMasterPassword,
        undefined,
        async ({ api, currentAuthKey, gen, uid }) => {
          await api.deleteAccount(currentAuthKey);
          if (!isSameSession(this, gen, uid)) {
            return;
          }
          await this.clearLocalSession();
        },
      );
    },

    async refreshAccountOverview(): Promise<void> {
      if (!this.account) return;
      const gen = sessionGeneration;
      const uid = this.account.userId;
      const api = getOrCreateCloudApiClient(this);
      const [overview, sessions] = await Promise.all([api.getMe(), api.listSessions()]);
      // 若期间发生登出或账号切换，丢弃过期响应，绝不把已清空的 account 写回
      if (!isSameSession(this, gen, uid) || !this.account) return;
      this.sessions = sessions;
      this.account = {
        ...this.account,
        planId: overview.plan.id,
        planName: overview.plan.name,
        quotaBytes: overview.plan.quotaBytes,
        storageUsedBytes: overview.storage.usedBytes,
        storageDriver: overview.storage.driver,
        storageWritePaused: overview.system.storageWritePaused,
      };
      await CloudVaultMetaService.saveAccount(this.account);
    },

    async revokeSession(sessionId: string): Promise<void> {
      const gen = sessionGeneration;
      const uid = this.account?.userId;
      const api = getOrCreateCloudApiClient(this);
      await api.revokeSession(sessionId);
      if (!isSameSession(this, gen, uid)) return;
      this.sessions = this.sessions.filter((s) => s.id !== sessionId);
    },

    async logout(all = false): Promise<void> {
      const outgoing = this.account
        ? {
            baseUrl: DEFAULT_CLOUD_API_ENDPOINT,
            accessToken: memoryAccessToken,
            accessTokenExpiresAt: memoryAccessTokenExpiresAt,
            accessTokenTtlMs: memoryAccessTokenTtlMs,
            refreshToken: this.account.refreshToken ?? null,
            useCookie: this.account.useCookie,
          }
        : null;

      // 先立即递增会话代际、取消在途请求并清空本地会话与同步元数据，避免登出过程中延迟回包泄漏旧账号数据
      await this.clearLocalSession();

      if (!outgoing) return;
      try {
        const logoutClient = new CloudApiClient(outgoing);
        await logoutClient.logout({
          ...(outgoing.refreshToken ? { refreshToken: outgoing.refreshToken } : {}),
          all,
        });
      } catch {
        // 即使网络不可达也已完成本机登录态与内存密钥清理
      }
    },

    async clearLocalSession(): Promise<void> {
      const inMemoryUserId = this.account?.userId;
      sessionGeneration += 1;
      busyActionSeq += 1;
      inFlightInitialize = null;
      resetSharedClient();
      unbindCloudHooks();
      memoryVaultKey = null;
      clearMemoryAccessToken();
      this.account = null;
      this.isUnlocked = false;
      this.isBusy = false;
      this.isSyncing = false;
      this.pendingRecoveryKey = null;
      this.sessions = [];
      this.lastSyncSummary = null;
      this.lastError = null;
      const previousUserId = inMemoryUserId ?? (await CloudVaultMetaService.loadAccount())?.userId;
      await CloudDeviceKeyService.clear();
      await snapshotIncompleteBooksBeforeClear(previousUserId);
      await CloudVaultMetaService.clearSessionAndItems();
    },

    async syncNow(): Promise<{
      latestSeq: number;
      pulledCount: number;
      invalidatedChapters: number;
      pushedCount: number;
    }> {
      const empty = { latestSeq: 0, pulledCount: 0, invalidatedChapters: 0, pushedCount: 0 };
      return runExclusiveVaultTask(this, empty, async ({ engine, gen, uid }) => {
        let bootstrappedDuringPull = false;
        let notifiedBootstrap = false;
        const notifyBootstrapIfNeeded = () => {
          if (
            notifiedBootstrap ||
            !bootstrappedDuringPull ||
            !isSameSession(this, gen, uid) ||
            !this.account
          ) {
            return;
          }
          notifiedBootstrap = true;
          resetMemoryHydrationState();
          this.memoryBootstrapTick += 1;
        };

        try {
          const res = await engine.syncBidirectional(this.account!.lastSyncedSeq, {
            onPullCompleted: async (pull) => {
              if (!isSameSession(this, gen, uid) || !this.account) return;
              if (pull.bootstrapped) {
                bootstrappedDuringPull = true;
              }
              const nextSeq = Math.max(this.account.lastSyncedSeq, pull.latestSeq);
              const storageChanged =
                pull.storageUsedBytes !== undefined &&
                pull.storageUsedBytes !== this.account.storageUsedBytes;
              if (nextSeq !== this.account.lastSyncedSeq || storageChanged) {
                this.account = {
                  ...this.account,
                  lastSyncedSeq: nextSeq,
                  ...(pull.storageUsedBytes !== undefined
                    ? { storageUsedBytes: pull.storageUsedBytes }
                    : {}),
                };
                await CloudVaultMetaService.saveAccount(this.account);
              }
            },
          });
          if (!isSameSession(this, gen, uid) || !this.account) {
            return empty;
          }
          if (res.bootstrapped) {
            bootstrappedDuringPull = true;
          }
          const now = Date.now();
          this.account = {
            ...this.account,
            lastSyncedSeq: Math.max(this.account.lastSyncedSeq, res.latestSeq),
            lastSyncTime: now,
            ...(res.storageUsedBytes !== undefined
              ? { storageUsedBytes: res.storageUsedBytes }
              : {}),
            storageWritePaused: false,
          };
          await CloudVaultMetaService.saveAccount(this.account);
          if (!isSameSession(this, gen, uid)) {
            return empty;
          }
          notifyBootstrapIfNeeded();
          this.lastSyncSummary = {
            pulledCount: res.pulledCount,
            invalidatedChapters: res.invalidatedChapters,
            pushedCount: res.pushedCount,
            syncedAt: now,
          };
          return res;
        } finally {
          // 推送阶段结束或异常退出后再触发记忆预热，避免独立预热引擎与 pushLocalSnapshot 快照扫描竞态
          notifyBootstrapIfNeeded();
        }
      });
    },

    async isChapterRemotePending(bookId: string, chapterId: string): Promise<boolean> {
      const meta = await CloudVaultMetaService.getItem(cloudChapterKey(bookId, chapterId));
      return Boolean(meta?.remoteNeedsFetch);
    },

    async fetchChapterOnDemand(
      bookId: string,
      chapterId: string,
    ): Promise<Paragraph[] | undefined> {
      if (!this.account || !memoryVaultKey) return undefined;
      const gen = sessionGeneration;
      const uid = this.account.userId;
      const inflightKey = `${gen}:${cloudChapterKey(bookId, chapterId)}`;
      const existingTask = inFlightChapterFetches.get(inflightKey);
      if (existingTask) return existingTask;

      let task: Promise<Paragraph[] | undefined> | null = null;
      task = (async () => {
        try {
          return await createCloudSyncEngine(this).fetchChapterOnDemand(bookId, chapterId);
        } catch (err) {
          if (err instanceof CloudSyncSessionInvalidatedError || !isSameSession(this, gen, uid)) {
            return undefined;
          }
          throw err;
        } finally {
          if (inFlightChapterFetches.get(inflightKey) === task) {
            inFlightChapterFetches.delete(inflightKey);
          }
        }
      })();

      inFlightChapterFetches.set(inflightKey, task);
      return task;
    },

    async fetchBookMemories(bookId: string): Promise<number> {
      if (!this.account || !memoryVaultKey) return 0;
      return fetchAndTrackBookMemories(this, bookId, sessionGeneration, this.account.userId);
    },

    /**
     * 按需预热单本书历史记忆（带单飞并发去重、跨刷新持久化标记与离线降级）：
     * - 仅在新设备 bootstrap 后或 `resetRequired` 重建后执行一次远端拉取；
     * - 离线/网络失败时不标记已预热，降级使用本地 IndexedDB 记忆，下次打开或读取时自动重试。
     */
    async ensureBookMemoriesHydrated(bookId: string): Promise<number> {
      if (!bookId || !this.account || !memoryVaultKey) return 0;
      if (hydratedMemoryBookIds.has(bookId)) return 0;

      const existingTask = inFlightMemoryHydrations.get(bookId);
      if (existingTask) return existingTask;

      const gen = sessionGeneration;
      const uid = this.account.userId;
      let task: Promise<number> | null = null;
      task = (async () => {
        try {
          const bookMeta = await CloudVaultMetaService.getItem(cloudBookKey(bookId));
          if (!isSameSession(this, gen, uid) || !memoryVaultKey) return 0;
          if (bookMeta?.memoriesHydrated) {
            hydratedMemoryBookIds.add(bookId);
            return 0;
          }
          return await fetchAndTrackBookMemories(this, bookId, gen, uid);
        } catch (err) {
          console.warn('[cloud-sync] 预热书籍记忆失败，降级使用本地记忆:', err);
          return 0;
        } finally {
          if (inFlightMemoryHydrations.get(bookId) === task) {
            inFlightMemoryHydrations.delete(bookId);
          }
        }
      })();

      inFlightMemoryHydrations.set(bookId, task);
      return task;
    },

    async deleteBookRemote(bookId: string): Promise<void> {
      if (!this.account || !memoryVaultKey) return;
      hydratedMemoryBookIds.delete(bookId);
      const gen = sessionGeneration;
      const uid = this.account.userId;
      try {
        const res = await createCloudSyncEngine(this).deleteBookRemote(bookId);
        if (!isSameSession(this, gen, uid) || !this.account) return;
        // 仅更新存储占用，不快进拉取游标 lastSyncedSeq，避免跳过他端并发写入
        this.account = {
          ...this.account,
          storageUsedBytes: res.storageUsedBytes,
        };
        await CloudVaultMetaService.saveAccount(this.account);
      } catch (err) {
        if (err instanceof CloudSyncSessionInvalidatedError || !isSameSession(this, gen, uid)) {
          return;
        }
        throw err;
      }
    },

    /**
     * 导出完整备份或构建 Gist 上传快照前校验并补齐云端尚未缓存或已失效的章节正文与历史记忆：
     * - 未启用/已登出云同步时，仍核对独立保留的本地完整性标记（`incomplete:*`），存在缺章/失效/未预热记忆则明确中止；
     * - 已启用但未解锁且存在缺章/失效/未预热记忆时明确中止，避免生成残缺备份或覆盖远端 Gist；
     * - 已解锁时按需从云端拉齐所有缺失/失效章节与未预热记忆并清理完整性标记，任何网络或会话错误均明确抛出中止。
     */
    async ensureFullLocalDataForExport(
      books: Novel[],
    ): Promise<{ hydratedChapterIds: Set<string>; hydratedMemoryBookIds: Set<string> }> {
      const hydratedChapterIds = new Set<string>();
      const hydratedMemoryBookIds = new Set<string>();
      if (books.length === 0) return { hydratedChapterIds, hydratedMemoryBookIds };
      const persisted = this.account ?? (await CloudVaultMetaService.loadAccount()) ?? null;
      if (!persisted?.enabled) {
        if (await hasUncachedCloudDataForExport(books, true)) {
          throw new Error(
            '部分书籍仍有尚未从云端缓存到本机的章节正文或历史记忆，当前未登录 Tsukuyomi Cloud；请重新登录并解锁云同步补齐后再继续导出或同步',
          );
        }
        return { hydratedChapterIds, hydratedMemoryBookIds };
      }

      if (!this.isUnlocked || !memoryVaultKey || !this.account) {
        if (await hasUncachedCloudDataForExport(books)) {
          throw new Error(
            '云同步已启用但密文库尚未解锁，部分章节正文或历史记忆尚未缓存到本机；请先在云同步设置中解锁后再继续导出或同步',
          );
        }
        return { hydratedChapterIds, hydratedMemoryBookIds };
      }

      const gen = sessionGeneration;
      const uid = this.account.userId;
      const engine = createCloudSyncEngine(this);
      const { metaMap, incompleteMap } = await loadExportCompletenessMaps();

      for (const book of books) {
        const { hydratedChapterIds: fetchedIds, hydratedMemories } =
          await hydrateCloudBookForExport(this, engine, book, metaMap, incompleteMap, gen, uid);
        if (hydratedMemories) {
          hydratedMemoryBookIds.add(book.id);
        }
        for (const chId of fetchedIds) {
          hydratedChapterIds.add(chId);
        }
      }
      return { hydratedChapterIds, hydratedMemoryBookIds };
    },
  },
});

if (import.meta.hot) {
  import.meta.hot.accept(acceptHMRUpdate(useCloudSyncStore, import.meta.hot));
}
