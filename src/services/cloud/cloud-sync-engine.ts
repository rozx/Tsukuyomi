import type { Memory } from 'src/models/memory';
import type { CoverHistoryItem, Novel, Paragraph } from 'src/models/novel';
import type { AppSettings } from 'src/models/settings';
import type { AIModel } from 'src/services/ai/types/ai-model';
import {
  CURRENT_CIPHER_VERSION,
  cloudBookKey,
  cloudChapterKey,
  cloudMemoryKey,
  cloudMetaItemStoreKey,
  cloudSingletonKey,
  type CloudBatchOperation,
  type CloudVaultItemKind,
  type CloudVaultItemMeta,
  type CloudVaultItemRecord,
  type CloudVaultItemSyncState,
} from 'src/models/cloud-sync';
import {
  normalizeMemoriesForSync,
  sortAIModelsById,
  sortCoversById,
  stripAppSettingsLocalFields,
  stripNovelLocalFields,
} from 'src/utils/sync-strip';
import { canonicalStringify } from 'src/utils/canonical-json';
import { decryptVaultItem, encryptVaultItem, sha256HexString } from './cloud-crypto';
import type { CloudApiClient } from './cloud-api-client';
import { CloudVaultMetaService } from './cloud-vault-meta';

const MAX_BATCH_OPS = 50;
const MAX_BATCH_APPROX_BYTES = 3_200_000;
const MAX_CONFLICT_RETRIES = 3;

export interface CloudChapterPayload {
  bookId: string;
  chapterId: string;
  paragraphs: Paragraph[];
}

/**
 * 同步引擎本地数据读写适配器：将服务层与 Pinia store 解耦（遵守 ESLint 架构边界）。
 */
export interface CloudLocalDataAdapter {
  getSettings(): AppSettings;
  applySettings(settings: AppSettings): Promise<void>;
  getAIModels(): AIModel[];
  applyAIModels(models: AIModel[]): Promise<void>;
  getCoverHistory(): CoverHistoryItem[];
  applyCoverHistory(covers: CoverHistoryItem[]): Promise<void>;
  getBooks(): Novel[];
  upsertBook(book: Novel): Promise<void>;
  deleteBook(bookId: string): Promise<void>;
  loadChapterContent(bookId: string, chapterId: string): Promise<Paragraph[] | undefined>;
  saveChapterContent(bookId: string, chapterId: string, paragraphs: Paragraph[]): Promise<void>;
  deleteChapterContent(bookId: string, chapterId: string): Promise<void>;
  getBookMemories(bookId: string): Promise<Memory[]>;
  upsertMemory(memory: Memory): Promise<void>;
  deleteMemory(bookId: string, memoryId: string): Promise<void>;
}

export interface CloudSyncEngineOptions {
  api: CloudApiClient;
  adapter: CloudLocalDataAdapter;
  userId: string;
  vaultKey: Uint8Array;
}

export interface CloudSyncPullResult {
  latestSeq: number;
  appliedCount: number;
  invalidatedChapters: number;
  storageUsedBytes?: number;
}

export interface CloudSyncPushResult {
  latestSeq: number;
  pushedCount: number;
  storageUsedBytes?: number;
}

function stripChapterBodiesFromBook(novel: Novel): Novel {
  const stripped = stripNovelLocalFields(novel);
  if (!Array.isArray(stripped.volumes)) return stripped;
  return {
    ...stripped,
    volumes: stripped.volumes.map((vol) => ({
      ...vol,
      ...(Array.isArray(vol.chapters)
        ? {
            chapters: vol.chapters.map((ch) => {
              const { content: _c, contentLoaded: _cl, originalContent: _oc, ...meta } = ch;
              return meta;
            }),
          }
        : {}),
    })),
  };
}

function reviveNovelDates(raw: Novel): Novel {
  return {
    ...raw,
    createdAt: raw.createdAt instanceof Date ? raw.createdAt : new Date(raw.createdAt),
    lastEdited: raw.lastEdited instanceof Date ? raw.lastEdited : new Date(raw.lastEdited),
    ...(Array.isArray(raw.volumes)
      ? {
          volumes: raw.volumes.map((v) => ({
            ...v,
            ...(Array.isArray(v.chapters)
              ? {
                  chapters: v.chapters.map((c) => ({
                    ...c,
                    createdAt: c.createdAt instanceof Date ? c.createdAt : new Date(c.createdAt),
                    lastEdited:
                      c.lastEdited instanceof Date ? c.lastEdited : new Date(c.lastEdited),
                    ...(c.lastUpdated
                      ? {
                          lastUpdated:
                            c.lastUpdated instanceof Date ? c.lastUpdated : new Date(c.lastUpdated),
                        }
                      : {}),
                  })),
                }
              : {}),
          })),
        }
      : {}),
  };
}

function mergeChapterParagraphs(local: Paragraph[], remote: Paragraph[]): Paragraph[] {
  const remoteMap = new Map(remote.map((p) => [p.id, p]));
  const merged = local.map((lp) => {
    const rp = remoteMap.get(lp.id);
    if (!rp) return lp;
    const byId = new Map(rp.translations.map((t) => [t.id, t]));
    for (const lt of lp.translations) {
      byId.set(lt.id, lt);
    }
    return {
      ...rp,
      ...lp,
      translations: Array.from(byId.values()),
    };
  });
  const localIds = new Set(local.map((p) => p.id));
  for (const rp of remote) {
    if (!localIds.has(rp.id)) merged.push(rp);
  }
  return merged;
}

function toSyncState(
  meta: CloudVaultItemMeta,
  overrides: {
    etag?: string | undefined;
    localHash?: string | undefined;
    remoteNeedsFetch?: boolean;
    dirty?: boolean;
    deletedLocally?: boolean;
  } = {},
): CloudVaultItemSyncState {
  const { etag, localHash, ...rest } = overrides;
  return {
    key: cloudMetaItemStoreKey(meta.key),
    vaultKey: meta.key,
    kind: meta.kind,
    bookId: meta.bookId,
    itemId: meta.itemId,
    version: meta.version,
    seq: meta.seq,
    remoteNeedsFetch: false,
    dirty: false,
    deletedLocally: false,
    updatedAt: meta.updatedAt,
    ...rest,
    ...(etag !== undefined ? { etag } : {}),
    ...(localHash !== undefined ? { localHash } : {}),
  };
}

interface PendingSnapshotEntry {
  vaultKey: string;
  kind: CloudVaultItemKind;
  bookId: string | null;
  itemId: string;
  payload: unknown;
  localHash: string;
}

export class CloudSyncEngine {
  private readonly api: CloudApiClient;
  private readonly adapter: CloudLocalDataAdapter;
  private readonly userId: string;
  private readonly vaultKey: Uint8Array;

  constructor(options: CloudSyncEngineOptions) {
    this.api = options.api;
    this.adapter = options.adapter;
    this.userId = options.userId;
    this.vaultKey = options.vaultKey;
  }

  private async decryptAndApplyRecord(record: CloudVaultItemRecord): Promise<string | undefined> {
    if (record.deleted || !record.ciphertextBase64) return undefined;

    if (record.kind === 'singleton') {
      if (record.itemId === 'settings') {
        const remote = await decryptVaultItem<AppSettings>(
          this.vaultKey,
          this.userId,
          record.key,
          record.cipherVersion,
          record.ciphertextBase64,
        );
        const normalized = stripAppSettingsLocalFields(remote);
        await this.adapter.applySettings({
          ...normalized,
          lastEdited: new Date(normalized.lastEdited),
        });
        return sha256HexString(canonicalStringify(normalized));
      }
      if (record.itemId === 'ai_models') {
        const remote = await decryptVaultItem<AIModel[]>(
          this.vaultKey,
          this.userId,
          record.key,
          record.cipherVersion,
          record.ciphertextBase64,
        );
        const sorted = sortAIModelsById(remote);
        await this.adapter.applyAIModels(sorted);
        return sha256HexString(canonicalStringify(sorted));
      }
      if (record.itemId === 'cover_history') {
        const remote = await decryptVaultItem<CoverHistoryItem[]>(
          this.vaultKey,
          this.userId,
          record.key,
          record.cipherVersion,
          record.ciphertextBase64,
        );
        const sorted = sortCoversById(
          remote.map((c) => ({
            ...c,
            addedAt: c.addedAt instanceof Date ? c.addedAt : new Date(c.addedAt),
          })),
        );
        await this.adapter.applyCoverHistory(sorted);
        return sha256HexString(canonicalStringify(sorted));
      }
      return undefined;
    }

    if (record.kind === 'book') {
      const remote = await decryptVaultItem<Novel>(
        this.vaultKey,
        this.userId,
        record.key,
        record.cipherVersion,
        record.ciphertextBase64,
      );
      const revived = reviveNovelDates(remote);
      await this.adapter.upsertBook(revived);
      return sha256HexString(canonicalStringify(stripChapterBodiesFromBook(revived)));
    }

    if (record.kind === 'memory') {
      const remote = await decryptVaultItem<Memory>(
        this.vaultKey,
        this.userId,
        record.key,
        record.cipherVersion,
        record.ciphertextBase64,
      );
      await this.adapter.upsertMemory(remote);
      return sha256HexString(canonicalStringify(remote));
    }

    if (record.kind === 'chapter' && record.bookId) {
      const remote = await decryptVaultItem<CloudChapterPayload>(
        this.vaultKey,
        this.userId,
        record.key,
        record.cipherVersion,
        record.ciphertextBase64,
      );
      await this.adapter.saveChapterContent(record.bookId, record.itemId, remote.paragraphs);
      return sha256HexString(canonicalStringify(remote));
    }

    return undefined;
  }

  /**
   * 新设备冷启动或游标过旧时调用：只拉取 singletons + 书籍元数据，绝不一次性下载章节正文。
   */
  async bootstrapFromCloud(): Promise<CloudSyncPullResult> {
    const data = await this.api.bootstrap();
    const metaUpdates: CloudVaultItemSyncState[] = [];
    let appliedCount = 0;

    for (const rec of [...data.singletons, ...data.books]) {
      const localHash = await this.decryptAndApplyRecord(rec);
      metaUpdates.push(toSyncState(rec, { localHash }));
      appliedCount += 1;
    }

    await CloudVaultMetaService.putItems(metaUpdates);
    return {
      latestSeq: data.latestSeq,
      appliedCount,
      invalidatedChapters: 0,
      storageUsedBytes: data.storageUsedBytes,
    };
  }

  private async applyRemoteDeletion(change: CloudVaultItemMeta): Promise<void> {
    if (!change.bookId) return;
    if (change.kind === 'book') {
      await this.adapter.deleteBook(change.bookId);
    } else if (change.kind === 'chapter') {
      await this.adapter.deleteChapterContent(change.bookId, change.itemId);
    } else if (change.kind === 'memory') {
      await this.adapter.deleteMemory(change.bookId, change.itemId);
    }
  }

  private async applyRemoteChange(
    change: CloudVaultItemMeta,
  ): Promise<{ meta: CloudVaultItemSyncState | null; applied: number; invalidated: number }> {
    const existing = await CloudVaultMetaService.getItem(change.key);

    if (change.deleted) {
      await this.applyRemoteDeletion(change);
      return {
        meta: toSyncState(change, { remoteNeedsFetch: false, dirty: false }),
        applied: 1,
        invalidated: 0,
      };
    }

    if (existing && existing.version >= change.version && !existing.remoteNeedsFetch) {
      return {
        meta: { ...existing, seq: change.seq, updatedAt: change.updatedAt },
        applied: 0,
        invalidated: 0,
      };
    }

    // Cloud-Backed Local-First 核心：章节正文不急切拉取，只标记失效/待拉取
    if (change.kind === 'chapter') {
      return {
        meta: toSyncState(change, {
          etag: existing?.etag,
          localHash: existing?.localHash,
          remoteNeedsFetch: true,
          dirty: existing?.dirty ?? false,
        }),
        applied: 0,
        invalidated: 1,
      };
    }

    // singleton / book / memory 轻量元数据直接拉取并解密合并
    const fetched = await this.api.getItem(change.key, existing?.etag);
    if (fetched.status === 'ok') {
      const localHash = await this.decryptAndApplyRecord(fetched.item);
      return {
        meta: toSyncState(fetched.item, { etag: fetched.etag, localHash }),
        applied: 1,
        invalidated: 0,
      };
    }
    if (fetched.status === 'not_modified' && existing) {
      return {
        meta: { ...existing, version: change.version, seq: change.seq },
        applied: 0,
        invalidated: 0,
      };
    }
    return { meta: null, applied: 0, invalidated: 0 };
  }

  /**
   * 基于单调 `seq` 拉取远端增量变更：
   * - singleton / book / memory 立即拉取并解密应用
   * - chapter 仅标记 `remoteNeedsFetch = true`（若本地无脏改），打开章节时再按需懒加载
   * - 墓碑条目同步清理本地记录
   */
  async pullChanges(sinceSeq: number): Promise<CloudSyncPullResult> {
    let cursor = sinceSeq;
    let latestSeq = sinceSeq;
    let appliedCount = 0;
    let invalidatedChapters = 0;

    while (true) {
      const page = await this.api.getChanges(cursor, 500);
      if (page.resetRequired) {
        return this.bootstrapFromCloud();
      }
      latestSeq = Math.max(latestSeq, page.latestSeq);

      const metaUpdates: CloudVaultItemSyncState[] = [];
      for (const change of page.changes) {
        cursor = Math.max(cursor, change.seq);
        const outcome = await this.applyRemoteChange(change);
        if (outcome.meta) metaUpdates.push(outcome.meta);
        appliedCount += outcome.applied;
        invalidatedChapters += outcome.invalidated;
      }

      if (metaUpdates.length > 0) {
        await CloudVaultMetaService.putItems(metaUpdates);
      }
      if (!page.hasMore || page.changes.length === 0) {
        break;
      }
    }

    return { latestSeq, appliedCount, invalidatedChapters };
  }

  /**
   * 按章按需懒加载：若本地热缓存缺失或已被增量游标标记 `remoteNeedsFetch`，从远端拉取并写入本地缓存。
   */
  async fetchChapterOnDemand(bookId: string, chapterId: string): Promise<Paragraph[] | undefined> {
    const key = cloudChapterKey(bookId, chapterId);
    const meta = await CloudVaultMetaService.getItem(key);
    const localCached = await this.adapter.loadChapterContent(bookId, chapterId);

    if (localCached && meta && !meta.remoteNeedsFetch) {
      return localCached;
    }

    const res = await this.api.getItem(key, meta?.remoteNeedsFetch ? undefined : meta?.etag);
    if (res.status === 'not_modified') {
      if (meta) {
        await CloudVaultMetaService.putItems([{ ...meta, remoteNeedsFetch: false }]);
      }
      return localCached;
    }
    if (res.status === 'not_found') {
      return localCached;
    }

    const localHash = await this.decryptAndApplyRecord(res.item);
    await CloudVaultMetaService.putItems([
      toSyncState(res.item, {
        etag: res.etag,
        localHash,
        remoteNeedsFetch: false,
      }),
    ]);
    return this.adapter.loadChapterContent(bookId, chapterId);
  }

  /**
   * 打开书籍时一次性预热该书全部记忆（单次 DO RPC），并保留本地已有 Bekko 语义向量。
   */
  async fetchBookMemories(bookId: string): Promise<number> {
    const records = await this.api.getBookMemories(bookId);
    const metaUpdates: CloudVaultItemSyncState[] = [];
    let count = 0;

    for (const rec of records) {
      const localHash = await this.decryptAndApplyRecord(rec);
      metaUpdates.push(toSyncState(rec, { localHash }));
      count += 1;
    }

    await CloudVaultMetaService.putItems(metaUpdates);
    return count;
  }

  private async collectLocalSnapshot(): Promise<PendingSnapshotEntry[]> {
    const entries: PendingSnapshotEntry[] = [];

    const cleanSettings = stripAppSettingsLocalFields(this.adapter.getSettings());
    entries.push({
      vaultKey: cloudSingletonKey('settings'),
      kind: 'singleton',
      bookId: null,
      itemId: 'settings',
      payload: cleanSettings,
      localHash: await sha256HexString(canonicalStringify(cleanSettings)),
    });

    const sortedModels = sortAIModelsById(this.adapter.getAIModels());
    entries.push({
      vaultKey: cloudSingletonKey('ai_models'),
      kind: 'singleton',
      bookId: null,
      itemId: 'ai_models',
      payload: sortedModels,
      localHash: await sha256HexString(canonicalStringify(sortedModels)),
    });

    const sortedCovers = sortCoversById(this.adapter.getCoverHistory());
    entries.push({
      vaultKey: cloudSingletonKey('cover_history'),
      kind: 'singleton',
      bookId: null,
      itemId: 'cover_history',
      payload: sortedCovers,
      localHash: await sha256HexString(canonicalStringify(sortedCovers)),
    });

    const books = this.adapter.getBooks();
    for (const book of books) {
      const bookMeta = stripChapterBodiesFromBook(book);
      entries.push({
        vaultKey: cloudBookKey(book.id),
        kind: 'book',
        bookId: book.id,
        itemId: book.id,
        payload: bookMeta,
        localHash: await sha256HexString(canonicalStringify(bookMeta)),
      });

      for (const vol of book.volumes ?? []) {
        for (const ch of vol.chapters ?? []) {
          const paragraphs = await this.adapter.loadChapterContent(book.id, ch.id);
          if (paragraphs !== undefined) {
            const chapterPayload: CloudChapterPayload = {
              bookId: book.id,
              chapterId: ch.id,
              paragraphs,
            };
            entries.push({
              vaultKey: cloudChapterKey(book.id, ch.id),
              kind: 'chapter',
              bookId: book.id,
              itemId: ch.id,
              payload: chapterPayload,
              localHash: await sha256HexString(canonicalStringify(chapterPayload)),
            });
          }
        }
      }

      const rawMemories = await this.adapter.getBookMemories(book.id);
      const normalized = normalizeMemoriesForSync({ [book.id]: rawMemories })[book.id] ?? [];
      for (const mem of normalized) {
        entries.push({
          vaultKey: cloudMemoryKey(book.id, mem.id),
          kind: 'memory',
          bookId: book.id,
          itemId: mem.id,
          payload: mem,
          localHash: await sha256HexString(canonicalStringify(mem)),
        });
      }
    }

    return entries;
  }

  private async resolveConflictPayload(
    entry: PendingSnapshotEntry,
    remoteRecord: CloudVaultItemRecord,
  ): Promise<unknown> {
    if (remoteRecord.deleted || !remoteRecord.ciphertextBase64) {
      return entry.payload;
    }
    if (entry.kind === 'chapter') {
      const localChapter = entry.payload as CloudChapterPayload;
      const remoteChapter = await decryptVaultItem<CloudChapterPayload>(
        this.vaultKey,
        this.userId,
        remoteRecord.key,
        remoteRecord.cipherVersion,
        remoteRecord.ciphertextBase64,
      );
      const mergedParagraphs = mergeChapterParagraphs(
        localChapter.paragraphs,
        remoteChapter.paragraphs,
      );
      if (entry.bookId) {
        await this.adapter.saveChapterContent(entry.bookId, entry.itemId, mergedParagraphs);
      }
      return {
        bookId: localChapter.bookId,
        chapterId: localChapter.chapterId,
        paragraphs: mergedParagraphs,
      };
    }
    // 其他轻量条目在冲突时保留本地最新快照并推进到远端版本号之上
    return entry.payload;
  }

  private buildDirtyQueue(
    entries: PendingSnapshotEntry[],
    existingMap: Map<string, CloudVaultItemSyncState>,
  ): {
    dirtyEntries: Array<{ entry: PendingSnapshotEntry; expectedVersion: number }>;
    dirtyMetaToPersist: CloudVaultItemSyncState[];
  } {
    const dirtyEntries: Array<{ entry: PendingSnapshotEntry; expectedVersion: number }> = [];
    const dirtyMetaToPersist: CloudVaultItemSyncState[] = [];

    for (const entry of entries) {
      const existing = existingMap.get(entry.vaultKey);
      const changed = !existing || existing.localHash !== entry.localHash || existing.dirty;
      if (!changed) continue;

      const expectedVersion = existing?.version ?? 0;
      dirtyEntries.push({ entry, expectedVersion });
      dirtyMetaToPersist.push({
        key: cloudMetaItemStoreKey(entry.vaultKey),
        vaultKey: entry.vaultKey,
        kind: entry.kind,
        bookId: entry.bookId,
        itemId: entry.itemId,
        version: expectedVersion,
        seq: existing?.seq ?? 0,
        ...(existing?.etag !== undefined ? { etag: existing.etag } : {}),
        ...(existing?.localHash !== undefined ? { localHash: existing.localHash } : {}),
        remoteNeedsFetch: false,
        dirty: true,
        deletedLocally: false,
        updatedAt: Date.now(),
      });
    }

    return { dirtyEntries, dirtyMetaToPersist };
  }

  private async encryptAndChunkDirtyEntries(
    dirtyEntries: Array<{ entry: PendingSnapshotEntry; expectedVersion: number }>,
  ): Promise<Array<Array<{ entry: PendingSnapshotEntry; op: CloudBatchOperation }>>> {
    const encryptedQueue: Array<{ entry: PendingSnapshotEntry; op: CloudBatchOperation }> = [];
    for (const item of dirtyEntries) {
      const ciphertextBase64 = await encryptVaultItem(
        this.vaultKey,
        this.userId,
        item.entry.vaultKey,
        CURRENT_CIPHER_VERSION,
        item.entry.payload,
      );
      encryptedQueue.push({
        entry: item.entry,
        op: {
          op: 'put',
          key: item.entry.vaultKey,
          ciphertextBase64,
          cipherVersion: CURRENT_CIPHER_VERSION,
          expectedVersion: item.expectedVersion,
        },
      });
    }

    const batches: Array<Array<{ entry: PendingSnapshotEntry; op: CloudBatchOperation }>> = [];
    let offset = 0;
    while (offset < encryptedQueue.length) {
      const batchItems: Array<{ entry: PendingSnapshotEntry; op: CloudBatchOperation }> = [];
      let approxBytes = 0;
      while (offset < encryptedQueue.length && batchItems.length < MAX_BATCH_OPS) {
        const next = encryptedQueue[offset]!;
        const opSize = next.op.op === 'put' ? next.op.ciphertextBase64.length + 128 : 128;
        if (batchItems.length > 0 && approxBytes + opSize > MAX_BATCH_APPROX_BYTES) {
          break;
        }
        batchItems.push(next);
        approxBytes += opSize;
        offset += 1;
      }
      batches.push(batchItems);
    }
    return batches;
  }

  private async pushBatchWithConflictRetry(
    batchItems: Array<{ entry: PendingSnapshotEntry; op: CloudBatchOperation }>,
  ): Promise<{ latestSeq: number; pushedCount: number; storageUsedBytes: number }> {
    for (let attempt = 0; attempt <= MAX_CONFLICT_RETRIES; attempt += 1) {
      const res = await this.api.batchOps(batchItems.map((b) => b.op));
      if (res.status === 'ok') {
        const entryByKey = new Map(batchItems.map((b) => [b.entry.vaultKey, b.entry]));
        await CloudVaultMetaService.putItems(
          res.applied.map((meta) =>
            toSyncState(meta, {
              localHash: entryByKey.get(meta.key)?.localHash,
              dirty: false,
              deletedLocally: false,
            }),
          ),
        );
        return {
          latestSeq: res.latestSeq,
          pushedCount: res.applied.length,
          storageUsedBytes: res.storageUsedBytes,
        };
      }

      // 409 冲突自动收敛：解密冲突条目合并后推进 expectedVersion 重试
      if (attempt >= MAX_CONFLICT_RETRIES || !res.conflict) {
        throw new Error(`云端同步版本冲突（${res.conflict?.key ?? 'unknown'}），请重试同步`);
      }
      const target = batchItems[res.conflict.index];
      if (!target) {
        throw new Error('云端批量同步返回了未知冲突索引');
      }
      const remoteVersion = res.conflict.current?.version ?? 0;
      const mergedPayload = res.conflict.current
        ? await this.resolveConflictPayload(target.entry, res.conflict.current)
        : target.entry.payload;
      const mergedHash = await sha256HexString(canonicalStringify(mergedPayload));
      const mergedCipher = await encryptVaultItem(
        this.vaultKey,
        this.userId,
        target.entry.vaultKey,
        CURRENT_CIPHER_VERSION,
        mergedPayload,
      );
      target.entry = { ...target.entry, payload: mergedPayload, localHash: mergedHash };
      target.op = {
        op: 'put',
        key: target.entry.vaultKey,
        ciphertextBase64: mergedCipher,
        cipherVersion: CURRENT_CIPHER_VERSION,
        expectedVersion: remoteVersion,
      };
    }

    throw new Error('云端同步冲突重试次数已耗尽');
  }

  /**
   * 增量扫描本地改动并批量加密推送至云端（单批 ≤ 50 条、≤ 3.2 MB）。
   * 推送前先持久化 dirty 标记；若触发 507 配额或全站 5 GB 熔断，本地脏队列原样保留不丢失。
   */
  async pushLocalSnapshot(): Promise<CloudSyncPushResult> {
    const entries = await this.collectLocalSnapshot();
    const existingList = await CloudVaultMetaService.listAllItems();
    const existingMap = new Map(existingList.map((item) => [item.vaultKey, item]));
    const { dirtyEntries, dirtyMetaToPersist } = this.buildDirtyQueue(entries, existingMap);

    if (dirtyEntries.length === 0) {
      return { latestSeq: 0, pushedCount: 0 };
    }

    // 先落盘 dirty 状态，确保网络中断或 507 熔断时脏队列不丢失
    await CloudVaultMetaService.putItems(dirtyMetaToPersist);

    let latestSeq = 0;
    let pushedCount = 0;
    let storageUsedBytes: number | undefined;

    const batches = await this.encryptAndChunkDirtyEntries(dirtyEntries);
    for (const batchItems of batches) {
      const committed = await this.pushBatchWithConflictRetry(batchItems);
      latestSeq = Math.max(latestSeq, committed.latestSeq);
      storageUsedBytes = committed.storageUsedBytes;
      pushedCount += committed.pushedCount;
    }

    return {
      latestSeq,
      pushedCount,
      ...(storageUsedBytes !== undefined ? { storageUsedBytes } : {}),
    };
  }

  async deleteBookRemote(bookId: string): Promise<{ latestSeq: number; storageUsedBytes: number }> {
    const res = await this.api.deleteBookCascade(bookId);
    await CloudVaultMetaService.deleteItemsForBook(bookId);
    return { latestSeq: res.latestSeq, storageUsedBytes: res.storageUsedBytes };
  }

  /**
   * 完整双向同步入口：冷启动走 bootstrap，常规走 delta changes，再批量推送本地脏变更。
   */
  async syncBidirectional(lastSyncedSeq: number): Promise<{
    latestSeq: number;
    pulledCount: number;
    invalidatedChapters: number;
    pushedCount: number;
    storageUsedBytes?: number;
  }> {
    const pull =
      lastSyncedSeq === 0 ? await this.bootstrapFromCloud() : await this.pullChanges(lastSyncedSeq);
    const push = await this.pushLocalSnapshot();
    const mergedStorageBytes = push.storageUsedBytes ?? pull.storageUsedBytes;
    return {
      latestSeq: Math.max(pull.latestSeq, push.latestSeq),
      pulledCount: pull.appliedCount,
      invalidatedChapters: pull.invalidatedChapters,
      pushedCount: push.pushedCount,
      ...(mergedStorageBytes !== undefined ? { storageUsedBytes: mergedStorageBytes } : {}),
    };
  }
}
