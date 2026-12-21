import type { Memory } from 'src/models/memory';
import type { Chapter, CoverHistoryItem, Novel, Paragraph } from 'src/models/novel';
import type { AppSettings } from 'src/models/settings';
import type { AIModel } from 'src/services/ai/types/ai-model';
import {
  CURRENT_CIPHER_VERSION,
  cloudBookKey,
  cloudChapterKey,
  cloudMemoryKey,
  cloudMetaItemStoreKey,
  cloudSingletonKey,
  makeCanonicalVaultEtag,
  type CloudBatchOperation,
  type CloudSyncPolicy,
  type CloudVaultItemKind,
  type CloudVaultItemMeta,
  type CloudVaultItemRecord,
  type CloudVaultItemSyncState,
} from 'src/models/cloud-sync';
import { memoryModifiedAt } from 'src/utils/memory-timestamps';
import {
  normalizeMemoriesForSync,
  sortAIModelsById,
  sortCoversById,
  stripAppSettingsLocalFields,
  stripNovelLocalFields,
} from 'src/utils/sync-strip';
import { canonicalStringify } from 'src/utils/canonical-json';
import {
  decryptVaultItem,
  encryptVaultItem,
  sha256HexString,
  type CloudVaultKey,
} from './cloud-crypto';
import { CloudApiError, type CloudApiClient } from './cloud-api-client';
import {
  mergeAIModelsForCloud,
  mergeChapterParagraphs,
  mergeCoverHistoryForCloud,
  mergeMemoryForCloud,
  mergeNovelMetadataForCloud,
  mergeSettingsForCloud,
  preserveLocalAIModelApiKeys,
  preserveLocalSettingsApiKeys,
  stripAIModelsApiKeys,
  stripSettingsApiKeys,
  toEpochMs,
  type ChapterStructurePreference,
} from './cloud-sync-merge';
import { CloudVaultMetaService } from './cloud-vault-meta';

const MAX_BATCH_OPS = 50;
const MAX_BATCH_APPROX_BYTES = 3_200_000;
const MAX_CONFLICT_RETRIES = 3;

export interface CloudChapterPayload {
  bookId: string;
  chapterId: string;
  paragraphs: Paragraph[];
}

export interface HydrateBookChaptersForExportOptions {
  metaMap: ReadonlyMap<string, CloudVaultItemSyncState>;
  incompletePendingIds?: ReadonlySet<string>;
  existingLocalChapterIds?: ReadonlySet<string>;
  onProgress?: (progress: { completed: number; total: number }) => void;
}

export interface HydrateBookChaptersForExportResult {
  hydratedChapterIds: string[];
  /** 服务端权威活跃章节 ID 列表（仅当 /chapters 端点可用时返回） */
  remoteChapterIds?: string[];
  /** 已被确认在云端不存在或已最新/已拉齐、可从 incomplete 标记移除的章节 ID */
  verifiedCompleteChapterIds: string[];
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
  saveChapterContentsBatch?(
    bookId: string,
    chapters: ReadonlyArray<{ chapterId: string; paragraphs: Paragraph[] }>,
  ): Promise<Map<string, Paragraph[]> | void>;
  getExistingChapterContentIds?(chapterIds?: readonly string[]): Promise<Set<string>>;
  deleteChapterContent(bookId: string, chapterId: string): Promise<void>;
  invalidateChapterCache?(bookId: string, chapterId: string): void | Promise<void>;
  getBookMemories(bookId: string): Promise<Memory[]>;
  upsertMemory(memory: Memory): Promise<void>;
  deleteMemory(bookId: string, memoryId: string): Promise<void>;
}

export class CloudSyncSessionInvalidatedError extends Error {
  constructor() {
    super('云端同步会话已失效，已中止在途操作');
    this.name = 'CloudSyncSessionInvalidatedError';
  }
}

export interface CloudSyncEngineOptions {
  api: CloudApiClient;
  adapter: CloudLocalDataAdapter;
  userId: string;
  vaultKey: CloudVaultKey;
  /** 检查当前同步引擎所属会话是否仍有效；若已登出/锁定/切换账号返回 false 立即中止读写 */
  isSessionActive?: () => boolean;
  /** 读取当前云同步策略（如是否同步 API Key），缺省默认开启同步 */
  getSyncPolicy?: () => CloudSyncPolicy;
  /** 远端下发了更新的云同步策略或执行清除后回调持久化 */
  onSyncPolicyUpdated?: (policy: CloudSyncPolicy) => void | Promise<void>;
  /** 可选会话级内存集合：记录当前同步周期内已确认远端 404 的无正文缺失章节键，避免重复打网 */
  knownAbsentChapterKeys?: Set<string>;
}

export interface CloudSyncPullResult {
  latestSeq: number;
  appliedCount: number;
  invalidatedChapters: number;
  storageUsedBytes?: number;
  bootstrapped?: boolean;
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

function toSyncState(
  meta: CloudVaultItemMeta,
  overrides: {
    version?: number;
    seq?: number;
    remoteVersion?: number | undefined;
    etag?: string | undefined;
    ciphertextSha256?: string | null | undefined;
    localHash?: string | undefined;
    chapterSourceHash?: string | undefined;
    bookVolumeIds?: string[] | undefined;
    bookChapterIds?: string[] | undefined;
    remoteChapterIds?: string[] | undefined;
    listItemIds?: string[] | undefined;
    remoteNeedsFetch?: boolean;
    memoriesHydrated?: boolean | undefined;
    chaptersReconciled?: boolean | undefined;
    confirmedDeleteSeq?: number | undefined;
    recreatedLocally?: boolean | undefined;
    dirty?: boolean;
    deletedLocally?: boolean;
  } = {},
): CloudVaultItemSyncState {
  const {
    etag,
    ciphertextSha256,
    localHash,
    chapterSourceHash,
    bookVolumeIds,
    bookChapterIds,
    remoteChapterIds,
    listItemIds,
    remoteVersion,
    memoriesHydrated,
    chaptersReconciled,
    confirmedDeleteSeq,
    recreatedLocally,
    ...rest
  } = overrides;
  const effectiveVersion = overrides.version ?? meta.version;
  const effectiveSha256 =
    'ciphertextSha256' in overrides
      ? (ciphertextSha256 ?? undefined)
      : (meta.ciphertextSha256 ?? undefined);
  const effectiveEtag = etag ?? makeCanonicalVaultEtag(effectiveVersion, effectiveSha256);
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
    ...(remoteVersion !== undefined ? { remoteVersion } : {}),
    ...(effectiveEtag !== undefined ? { etag: effectiveEtag } : {}),
    ...(effectiveSha256 !== undefined ? { ciphertextSha256: effectiveSha256 } : {}),
    ...(localHash !== undefined ? { localHash } : {}),
    ...(chapterSourceHash !== undefined ? { chapterSourceHash } : {}),
    ...(bookVolumeIds !== undefined ? { bookVolumeIds } : {}),
    ...(bookChapterIds !== undefined ? { bookChapterIds } : {}),
    ...(remoteChapterIds !== undefined ? { remoteChapterIds } : {}),
    ...(listItemIds !== undefined ? { listItemIds } : {}),
    ...(memoriesHydrated !== undefined ? { memoriesHydrated } : {}),
    ...(chaptersReconciled !== undefined ? { chaptersReconciled } : {}),
    ...(confirmedDeleteSeq !== undefined ? { confirmedDeleteSeq } : {}),
    ...(recreatedLocally !== undefined ? { recreatedLocally } : {}),
  };
}

interface PendingSnapshotEntry {
  vaultKey: string;
  kind: CloudVaultItemKind;
  bookId: string | null;
  itemId: string;
  payload: unknown;
  localHash: string;
  chapterSourceHash?: string;
  bookVolumeIds?: string[];
  bookChapterIds?: string[];
  listItemIds?: string[];
}

type ResolvedConflictPayload =
  | { deletedLocally: true; acceptRemoteDeletion?: false }
  | { acceptRemoteDeletion: true; deletedLocally?: false; deletedBookId?: string }
  | {
      deletedLocally?: false;
      acceptRemoteDeletion?: false;
      payload: unknown;
      matchesRemote?: boolean;
      remoteChapterSourceHash?: string;
      remoteBookVolumeIds?: string[];
      remoteBookChapterIds?: string[];
      remoteListItemIds?: string[];
    };

type BatchConflictResolution =
  | { action: 'retry'; updatedMeta?: CloudVaultItemSyncState }
  | { action: 'drop'; deletedBookId?: string; updatedMeta?: CloudVaultItemSyncState };

interface QueuedBatchItem {
  vaultKey: string;
  kind: CloudVaultItemKind;
  bookId: string | null;
  itemId: string;
  entry?: PendingSnapshotEntry;
  policyGuardOnly?: boolean;
  op: CloudBatchOperation;
}

function extractListItemIds(items: ReadonlyArray<{ id: string }>): string[] {
  const ids: string[] = [];
  const seen = new Set<string>();
  for (const item of items) {
    if (!seen.has(item.id)) {
      seen.add(item.id);
      ids.push(item.id);
    }
  }
  return ids;
}

function resolveListBaselineIds(existing: CloudVaultItemSyncState | undefined): {
  baselineIds?: readonly string[];
} {
  return existing?.listItemIds !== undefined ? { baselineIds: existing.listItemIds } : {};
}

function extractBookVolumeIds(novel: Novel): string[] {
  return extractListItemIds(novel.volumes ?? []);
}

function extractBookChapterIds(novel: Novel): string[] {
  const ids: string[] = [];
  const seen = new Set<string>();
  for (const vol of novel.volumes ?? []) {
    for (const ch of vol.chapters ?? []) {
      if (!seen.has(ch.id)) {
        seen.add(ch.id);
        ids.push(ch.id);
      }
    }
  }
  return ids;
}

function findChapterInBook(novel: Novel, chapterId: string): Chapter | undefined {
  for (const vol of novel.volumes ?? []) {
    for (const ch of vol.chapters ?? []) {
      if (ch.id === chapterId) return ch;
    }
  }
  return undefined;
}

function getBookEffectiveLastEditedMs(novel: Novel): number {
  let maxMs = toEpochMs(novel.lastEdited);
  for (const vol of novel.volumes ?? []) {
    for (const ch of vol.chapters ?? []) {
      const chMs = toEpochMs(ch.lastEdited);
      if (chMs > maxMs) maxMs = chMs;
    }
  }
  return maxMs;
}

function resolveBookDirectoryBaselines(existing: CloudVaultItemSyncState | undefined): {
  baselineVolumeIds?: readonly string[];
  baselineChapterIds?: readonly string[];
} {
  // 已有同步版本但缺少目录基线（旧元数据）时省略基线，交由胜出快照裁决避免复活已删卷章；
  // 仅从未同步的双端首次碰撞传空基线以保留双方新建卷章。
  const fallback = existing && existing.version > 0 ? undefined : [];
  const baselineVolumeIds = existing?.bookVolumeIds ?? fallback;
  const baselineChapterIds = existing?.bookChapterIds ?? fallback;
  return {
    ...(baselineVolumeIds !== undefined ? { baselineVolumeIds } : {}),
    ...(baselineChapterIds !== undefined ? { baselineChapterIds } : {}),
  };
}

async function computeChapterSourceHash(paragraphs: Paragraph[]): Promise<string> {
  return sha256HexString(canonicalStringify(paragraphs.map((p) => [p.id, p.text])));
}

function decideChapterStructurePreference(
  localSourceHash: string,
  remoteSourceHash: string,
  existing: CloudVaultItemSyncState | undefined,
): ChapterStructurePreference {
  if (localSourceHash === remoteSourceHash) return 'remote';
  const baseline = existing?.chapterSourceHash;
  if (baseline !== undefined) {
    const localChanged = localSourceHash !== baseline;
    const remoteChanged = remoteSourceHash !== baseline;
    if (!localChanged && remoteChanged) return 'remote';
    if (localChanged && !remoteChanged) return 'local';
    // 双方均修改过正文结构时，以云端已提交版本的结构为权威裁决，并合入同 ID 段落的本地译文
    return 'remote';
  }
  // 已有同步版本但缺少结构基线（旧元数据）时以远端为准避免复活删除；仅从未同步的双端首次碰撞保留并集
  return existing && existing.version > 0 ? 'remote' : 'union';
}

function hasLocalDrift(
  existing: CloudVaultItemSyncState | undefined,
  currentLocalHash: string | undefined,
  remoteHash: string,
  hasNonEmptyLocal: boolean,
): boolean {
  if (!hasNonEmptyLocal || currentLocalHash === undefined) return false;
  if (currentLocalHash === remoteHash) return false;
  if (existing?.dirty) return true;
  if (existing?.localHash !== undefined) return currentLocalHash !== existing.localHash;
  return true;
}

type CloudSettingsWirePayload = AppSettings & { __cloudSyncPolicy?: CloudSyncPolicy };

const DEFAULT_CLOUD_SYNC_POLICY: CloudSyncPolicy = { syncApiKeys: true, updatedAt: 0 };

function extractCloudSyncPolicy(raw: unknown): {
  policy: CloudSyncPolicy | undefined;
  settings: AppSettings;
} {
  if (!raw || typeof raw !== 'object') {
    return { policy: undefined, settings: raw as AppSettings };
  }
  const { __cloudSyncPolicy: rawPolicy, ...rest } = raw as CloudSettingsWirePayload;
  let policy: CloudSyncPolicy | undefined;
  if (
    rawPolicy &&
    typeof rawPolicy === 'object' &&
    typeof rawPolicy.syncApiKeys === 'boolean' &&
    typeof rawPolicy.updatedAt === 'number' &&
    Number.isFinite(rawPolicy.updatedAt) &&
    rawPolicy.updatedAt >= 0
  ) {
    policy = {
      syncApiKeys: rawPolicy.syncApiKeys,
      updatedAt: rawPolicy.updatedAt,
    };
  }
  return { policy, settings: rest as AppSettings };
}

function mergeCloudSyncPolicy(
  local: CloudSyncPolicy,
  remote: CloudSyncPolicy | undefined,
): { effective: CloudSyncPolicy; adoptedRemote: boolean; localAhead: boolean } {
  if (!remote) {
    const localAhead = local.updatedAt > 0 || !local.syncApiKeys;
    return { effective: local, adoptedRemote: false, localAhead };
  }
  if (remote.updatedAt > local.updatedAt) {
    return { effective: remote, adoptedRemote: true, localAhead: false };
  }
  if (remote.updatedAt === local.updatedAt) {
    // 同刻冲突时更隐私保守的 syncApiKeys=false 胜出
    if (!remote.syncApiKeys && local.syncApiKeys) {
      return { effective: remote, adoptedRemote: true, localAhead: false };
    }
    if (!local.syncApiKeys && remote.syncApiKeys) {
      return { effective: local, adoptedRemote: false, localAhead: true };
    }
    return { effective: local, adoptedRemote: false, localAhead: false };
  }
  return { effective: local, adoptedRemote: false, localAhead: true };
}

function buildSettingsWirePayload(
  settings: AppSettings,
  policy: CloudSyncPolicy,
): CloudSettingsWirePayload {
  const base = stripAppSettingsLocalFields(extractCloudSyncPolicy(settings).settings);
  const sanitized = policy.syncApiKeys ? base : stripSettingsApiKeys(base);
  // 仅当策略被显式配置（updatedAt > 0 或已关闭 API Key 同步）时写入策略元数据，保持旧版默认载荷完全一致
  if (policy.updatedAt > 0 || !policy.syncApiKeys) {
    return {
      ...sanitized,
      __cloudSyncPolicy: {
        syncApiKeys: policy.syncApiKeys,
        updatedAt: policy.updatedAt,
      },
    };
  }
  return sanitized;
}

function buildAIModelsWirePayload(models: AIModel[], policy: CloudSyncPolicy): AIModel[] {
  const sorted = sortAIModelsById(models);
  return policy.syncApiKeys ? sorted : stripAIModelsApiKeys(sorted);
}

function orderSingletonSettingsFirst<T extends { key: string }>(items: readonly T[]): T[] {
  const settingsKey = cloudSingletonKey('settings');
  const first: T[] = [];
  const rest: T[] = [];
  for (const item of items) {
    if (item.key === settingsKey) first.push(item);
    else rest.push(item);
  }
  return [...first, ...rest];
}

export class CloudSyncEngine {
  private readonly api: CloudApiClient;
  private readonly adapter: CloudLocalDataAdapter;
  private readonly userId: string;
  private readonly vaultKey: CloudVaultKey;
  private readonly isSessionActive: () => boolean;
  private readonly getSyncPolicyFn: () => CloudSyncPolicy;
  private readonly onSyncPolicyUpdatedFn?:
    ((policy: CloudSyncPolicy) => void | Promise<void>) | undefined;
  private readonly knownAbsentChapterKeys: Set<string>;
  private policyOverride: CloudSyncPolicy | null = null;

  constructor(options: CloudSyncEngineOptions) {
    this.api = options.api;
    this.adapter = options.adapter;
    this.userId = options.userId;
    this.vaultKey = options.vaultKey;
    this.isSessionActive = options.isSessionActive ?? (() => true);
    this.getSyncPolicyFn = options.getSyncPolicy ?? (() => DEFAULT_CLOUD_SYNC_POLICY);
    this.onSyncPolicyUpdatedFn = options.onSyncPolicyUpdated;
    this.knownAbsentChapterKeys = options.knownAbsentChapterKeys ?? new Set<string>();
  }

  private getEffectivePolicy(): CloudSyncPolicy {
    return this.policyOverride ?? this.getSyncPolicyFn();
  }

  private async updateEffectivePolicy(policy: CloudSyncPolicy): Promise<void> {
    this.policyOverride = { ...policy };
    if (this.onSyncPolicyUpdatedFn) {
      await this.onSyncPolicyUpdatedFn(this.policyOverride);
    }
  }

  private assertSessionActive(): void {
    if (!this.isSessionActive()) {
      throw new CloudSyncSessionInvalidatedError();
    }
  }

  private async putMetaItemsChecked(items: CloudVaultItemSyncState[]): Promise<void> {
    if (items.length === 0) return;
    this.assertSessionActive();
    await CloudVaultMetaService.putItems(items);
  }

  private async deleteMetaItemsChecked(keys: string[]): Promise<void> {
    if (keys.length === 0) return;
    this.assertSessionActive();
    await CloudVaultMetaService.deleteItems(keys);
  }

  private async loadMetaSnapshot(): Promise<{
    existingList: CloudVaultItemSyncState[];
    existingMap: Map<string, CloudVaultItemSyncState>;
  }> {
    this.assertSessionActive();
    const existingList = await CloudVaultMetaService.listAllItems();
    this.assertSessionActive();
    return {
      existingList,
      existingMap: new Map(existingList.map((item) => [item.vaultKey, item])),
    };
  }

  private async decryptRecordPayload<T>(record: CloudVaultItemRecord): Promise<T> {
    this.assertSessionActive();
    const payload = await decryptVaultItem<T>(
      this.vaultKey,
      this.userId,
      record.key,
      record.cipherVersion,
      record.ciphertextBase64!,
    );
    this.assertSessionActive();
    return payload;
  }

  private async applyRemoteSettings(
    record: CloudVaultItemRecord,
    existing: CloudVaultItemSyncState | undefined,
  ): Promise<{ localHash: string; dirty: boolean }> {
    const remoteDecrypted = await this.decryptRecordPayload<CloudSettingsWirePayload>(record);
    const { policy: remotePolicy, settings: remoteCleanRaw } =
      extractCloudSyncPolicy(remoteDecrypted);
    const policyOutcome = mergeCloudSyncPolicy(this.getEffectivePolicy(), remotePolicy);
    if (policyOutcome.adoptedRemote) {
      await this.updateEffectivePolicy(policyOutcome.effective);
    }
    const effectivePolicy = policyOutcome.effective;

    const remoteNorm = stripAppSettingsLocalFields(remoteCleanRaw);
    const remoteRevived: AppSettings = {
      ...remoteNorm,
      lastEdited: new Date(remoteNorm.lastEdited),
    };
    const remoteWire = buildSettingsWirePayload(remoteNorm, effectivePolicy);
    const remoteHash = await sha256HexString(canonicalStringify(remoteWire));

    const localRaw = this.adapter.getSettings();
    const localNorm = stripAppSettingsLocalFields(localRaw);
    const localWire = buildSettingsWirePayload(localNorm, effectivePolicy);
    const localHash = await sha256HexString(canonicalStringify(localWire));
    const localHasTimestamp =
      localNorm.lastEdited instanceof Date
        ? localNorm.lastEdited.getTime() > 0
        : Date.parse(String(localNorm.lastEdited ?? '')) > 0;

    const preserveLocalApiKeys = !effectivePolicy.syncApiKeys;

    if (hasLocalDrift(existing, localHash, remoteHash, localHasTimestamp)) {
      const merged = mergeSettingsForCloud(localNorm, remoteRevived, { preserveLocalApiKeys });
      const mergedWire = buildSettingsWirePayload(merged, effectivePolicy);
      const mergedHash = await sha256HexString(canonicalStringify(mergedWire));
      this.assertSessionActive();
      await this.adapter.applySettings(merged);
      const dirty = mergedHash !== remoteHash || policyOutcome.localAhead;
      if (!dirty) {
        const appliedHash = await sha256HexString(
          canonicalStringify(buildSettingsWirePayload(this.adapter.getSettings(), effectivePolicy)),
        );
        return { localHash: appliedHash, dirty: false };
      }
      return { localHash: remoteHash, dirty: true };
    }

    if (localNorm.quickStartDismissed === true && remoteRevived.quickStartDismissed !== true) {
      const basePreserved: AppSettings = { ...remoteRevived, quickStartDismissed: true };
      const preserved = preserveLocalApiKeys
        ? preserveLocalSettingsApiKeys(basePreserved, localRaw)
        : basePreserved;
      const preservedWire = buildSettingsWirePayload(preserved, effectivePolicy);
      const preservedHash = await sha256HexString(canonicalStringify(preservedWire));
      this.assertSessionActive();
      await this.adapter.applySettings(preserved);
      return {
        localHash: remoteHash,
        dirty: preservedHash !== remoteHash || policyOutcome.localAhead,
      };
    }

    const toApply = preserveLocalApiKeys
      ? preserveLocalSettingsApiKeys(remoteRevived, localRaw)
      : remoteRevived;
    this.assertSessionActive();
    await this.adapter.applySettings(toApply);
    if (policyOutcome.localAhead) {
      return { localHash: remoteHash, dirty: true };
    }
    const appliedHash = await sha256HexString(
      canonicalStringify(buildSettingsWirePayload(this.adapter.getSettings(), effectivePolicy)),
    );
    return { localHash: appliedHash, dirty: false };
  }

  private async applyRemoteListSingleton<T extends { id: string }>(
    remoteSorted: T[],
    localSorted: T[],
    existing: CloudVaultItemSyncState | undefined,
    mergeList: (local: T[], remote: T[], options?: { baselineIds?: readonly string[] }) => T[],
    applyList: (items: T[]) => Promise<void>,
  ): Promise<{ localHash: string; listItemIds: string[]; dirty: boolean }> {
    const remoteHash = await sha256HexString(canonicalStringify(remoteSorted));
    const remoteIds = extractListItemIds(remoteSorted);
    const localHash = await sha256HexString(canonicalStringify(localSorted));
    const hasLocalState =
      localSorted.length > 0 || (existing?.version ?? 0) > 0 || Boolean(existing?.dirty);
    if (hasLocalDrift(existing, localHash, remoteHash, hasLocalState)) {
      const merged = mergeList(localSorted, remoteSorted, resolveListBaselineIds(existing));
      const mergedHash = await sha256HexString(canonicalStringify(merged));
      this.assertSessionActive();
      await applyList(merged);
      return { localHash: remoteHash, listItemIds: remoteIds, dirty: mergedHash !== remoteHash };
    }
    this.assertSessionActive();
    await applyList(remoteSorted);
    return { localHash: remoteHash, listItemIds: remoteIds, dirty: false };
  }

  private async applyRemoteAIModels(
    record: CloudVaultItemRecord,
    existing: CloudVaultItemSyncState | undefined,
  ): Promise<{ localHash: string; listItemIds: string[]; dirty: boolean }> {
    const remoteSorted = sortAIModelsById(await this.decryptRecordPayload<AIModel[]>(record));
    const localSorted = sortAIModelsById(this.adapter.getAIModels());
    let policy = this.getEffectivePolicy();

    // 若增量变更先返回了 ai_models（或他端在 changes 与 getItem 之间刚完成云端密钥清除），
    // 在把空 apiKey 写入本机前先向远端 settings 确认最新策略，防止永久覆写本机已保存密钥。
    const wouldBlankLocalKey =
      policy.syncApiKeys &&
      localSorted.some((localModel) => {
        if (!localModel.apiKey) return false;
        const remoteMatch = remoteSorted.find((r) => r.id === localModel.id);
        return remoteMatch !== undefined && !remoteMatch.apiKey;
      });
    if (wouldBlankLocalKey) {
      policy = await this.refreshRemoteSyncPolicy();
    }

    if (policy.syncApiKeys) {
      return this.applyRemoteListSingleton(
        remoteSorted,
        localSorted,
        existing,
        mergeAIModelsForCloud,
        (items) => this.adapter.applyAIModels(items),
      );
    }

    // 关闭 API Key 同步时：用剥离 apiKey 后的规范视图比较哈希，应用到本地时强制保留本机同 ID 模型的 apiKey
    const remoteComparable = stripAIModelsApiKeys(remoteSorted);
    const localComparable = stripAIModelsApiKeys(localSorted);
    const remoteHash = await sha256HexString(canonicalStringify(remoteComparable));
    const remoteIds = extractListItemIds(remoteComparable);
    const localHash = await sha256HexString(canonicalStringify(localComparable));
    const hasLocalState =
      localSorted.length > 0 || (existing?.version ?? 0) > 0 || Boolean(existing?.dirty);

    if (hasLocalDrift(existing, localHash, remoteHash, hasLocalState)) {
      const merged = mergeAIModelsForCloud(localSorted, remoteComparable, {
        ...resolveListBaselineIds(existing),
        preserveLocalApiKeys: true,
      });
      const mergedHash = await sha256HexString(canonicalStringify(stripAIModelsApiKeys(merged)));
      this.assertSessionActive();
      await this.adapter.applyAIModels(merged);
      return { localHash: remoteHash, listItemIds: remoteIds, dirty: mergedHash !== remoteHash };
    }

    const appliedModels = preserveLocalAIModelApiKeys(remoteComparable, localSorted);
    this.assertSessionActive();
    await this.adapter.applyAIModels(appliedModels);
    return { localHash: remoteHash, listItemIds: remoteIds, dirty: false };
  }

  private async applyRemoteCoverHistory(
    record: CloudVaultItemRecord,
    existing: CloudVaultItemSyncState | undefined,
  ): Promise<{ localHash: string; listItemIds: string[]; dirty: boolean }> {
    const remoteRaw = await this.decryptRecordPayload<CoverHistoryItem[]>(record);
    const remoteSorted = sortCoversById(
      remoteRaw.map((c) => ({
        ...c,
        addedAt: c.addedAt instanceof Date ? c.addedAt : new Date(c.addedAt),
      })),
    );
    const localSorted = sortCoversById(this.adapter.getCoverHistory());
    return this.applyRemoteListSingleton(
      remoteSorted,
      localSorted,
      existing,
      mergeCoverHistoryForCloud,
      (items) => this.adapter.applyCoverHistory(items),
    );
  }

  private async applyRemoteBook(
    record: CloudVaultItemRecord,
    existing: CloudVaultItemSyncState | undefined,
  ): Promise<{
    localHash: string;
    bookVolumeIds: string[];
    bookChapterIds: string[];
    dirty: boolean;
  }> {
    const remoteRevived = reviveNovelDates(await this.decryptRecordPayload<Novel>(record));
    const remoteMeta = stripChapterBodiesFromBook(remoteRevived);
    const remoteHash = await sha256HexString(canonicalStringify(remoteMeta));
    const remoteVolumeIds = extractBookVolumeIds(remoteRevived);
    const remoteChapterIds = extractBookChapterIds(remoteRevived);

    const localBook = this.adapter.getBooks().find((b) => b.id === remoteRevived.id);
    if (localBook) {
      const localMeta = stripChapterBodiesFromBook(localBook);
      const localHash = await sha256HexString(canonicalStringify(localMeta));
      if (hasLocalDrift(existing, localHash, remoteHash, true)) {
        const merged = mergeNovelMetadataForCloud(
          localMeta,
          remoteRevived,
          resolveBookDirectoryBaselines(existing),
        );
        const mergedHash = await sha256HexString(
          canonicalStringify(stripChapterBodiesFromBook(merged)),
        );
        this.assertSessionActive();
        await this.adapter.upsertBook(merged);
        return {
          localHash: remoteHash,
          bookVolumeIds: remoteVolumeIds,
          bookChapterIds: remoteChapterIds,
          dirty: mergedHash !== remoteHash,
        };
      }
    }

    this.assertSessionActive();
    await this.adapter.upsertBook(remoteRevived);
    const storedAfter = this.adapter.getBooks().find((b) => b.id === remoteRevived.id);
    const appliedHash = storedAfter
      ? await sha256HexString(canonicalStringify(stripChapterBodiesFromBook(storedAfter)))
      : remoteHash;
    return {
      localHash: appliedHash,
      bookVolumeIds: remoteVolumeIds,
      bookChapterIds: remoteChapterIds,
      dirty: false,
    };
  }

  private async applyRemoteMemory(
    record: CloudVaultItemRecord,
    existing: CloudVaultItemSyncState | undefined,
  ): Promise<{ localHash: string; dirty: boolean }> {
    const remoteMem = await this.decryptRecordPayload<Memory>(record);
    const remoteNorm =
      normalizeMemoriesForSync({ [remoteMem.bookId]: [remoteMem] })[remoteMem.bookId]?.[0] ??
      remoteMem;
    const remoteHash = await sha256HexString(canonicalStringify(remoteNorm));

    const bookMems = await this.adapter.getBookMemories(remoteMem.bookId);
    const localMem = bookMems.find((m) => m.id === remoteMem.id);
    if (localMem) {
      const localNorm =
        normalizeMemoriesForSync({ [remoteMem.bookId]: [localMem] })[remoteMem.bookId]?.[0] ??
        localMem;
      const localHash = await sha256HexString(canonicalStringify(localNorm));
      if (localHash === remoteHash) {
        return { localHash: remoteHash, dirty: false };
      }
      if (hasLocalDrift(existing, localHash, remoteHash, true)) {
        const merged = mergeMemoryForCloud(localNorm, remoteNorm);
        const mergedHash = await sha256HexString(canonicalStringify(merged));
        if (mergedHash !== localHash) {
          this.assertSessionActive();
          await this.adapter.upsertMemory(merged);
        }
        return { localHash: remoteHash, dirty: mergedHash !== remoteHash };
      }
    }

    this.assertSessionActive();
    await this.adapter.upsertMemory(remoteMem);
    return { localHash: remoteHash, dirty: false };
  }

  private async reconcileLocalChapterWithRemote(
    bookId: string,
    chapterId: string,
    localParas: Paragraph[],
    remoteParagraphs: Paragraph[],
    remoteHash: string,
    remoteSourceHash: string,
    existing: CloudVaultItemSyncState | undefined,
  ): Promise<{
    finalParagraphs: Paragraph[];
    localHash: string;
    needsWrite: boolean;
    dirty: boolean;
  }> {
    const localPayload: CloudChapterPayload = {
      bookId,
      chapterId,
      paragraphs: localParas,
    };
    const localHash = await sha256HexString(canonicalStringify(localPayload));
    if (localHash === remoteHash) {
      return { finalParagraphs: localParas, localHash, needsWrite: false, dirty: false };
    }
    if (hasLocalDrift(existing, localHash, remoteHash, true)) {
      const localSourceHash = await computeChapterSourceHash(localParas);
      const pref = decideChapterStructurePreference(localSourceHash, remoteSourceHash, existing);
      const mergedParagraphs = mergeChapterParagraphs(localParas, remoteParagraphs, pref);
      const mergedPayload: CloudChapterPayload = {
        bookId,
        chapterId,
        paragraphs: mergedParagraphs,
      };
      const mergedHash = await sha256HexString(canonicalStringify(mergedPayload));
      return {
        finalParagraphs: mergedParagraphs,
        localHash: remoteHash,
        needsWrite: mergedHash !== localHash,
        dirty: mergedHash !== remoteHash,
      };
    }
    return {
      finalParagraphs: remoteParagraphs,
      localHash: remoteHash,
      needsWrite: true,
      dirty: false,
    };
  }

  private async applyRemoteChapter(
    record: CloudVaultItemRecord,
    existing: CloudVaultItemSyncState | undefined,
  ): Promise<{ localHash: string; chapterSourceHash: string; dirty: boolean } | undefined> {
    if (!record.bookId) return undefined;
    const remote = await this.decryptRecordPayload<CloudChapterPayload>(record);
    const remoteHash = await sha256HexString(canonicalStringify(remote));
    const remoteSourceHash = await computeChapterSourceHash(remote.paragraphs);

    const localParas = await this.adapter.loadChapterContent(record.bookId, record.itemId);
    if (localParas !== undefined) {
      const reconciled = await this.reconcileLocalChapterWithRemote(
        record.bookId,
        record.itemId,
        localParas,
        remote.paragraphs,
        remoteHash,
        remoteSourceHash,
        existing,
      );
      if (!reconciled.needsWrite) {
        return {
          localHash: reconciled.localHash,
          chapterSourceHash: remoteSourceHash,
          dirty: reconciled.dirty,
        };
      }
      if (reconciled.dirty) {
        this.assertSessionActive();
        await this.adapter.saveChapterContent(
          record.bookId,
          record.itemId,
          reconciled.finalParagraphs,
        );
        return {
          localHash: reconciled.localHash,
          chapterSourceHash: remoteSourceHash,
          dirty: true,
        };
      }
    }

    this.assertSessionActive();
    await this.adapter.saveChapterContent(record.bookId, record.itemId, remote.paragraphs);
    const savedParas =
      (await this.adapter.loadChapterContent(record.bookId, record.itemId)) ?? remote.paragraphs;
    const savedHash = await sha256HexString(
      canonicalStringify({
        bookId: record.bookId,
        chapterId: record.itemId,
        paragraphs: savedParas,
      }),
    );
    return { localHash: savedHash, chapterSourceHash: remoteSourceHash, dirty: false };
  }

  private async decryptAndApplyRecord(
    record: CloudVaultItemRecord,
    existing: CloudVaultItemSyncState | undefined,
  ): Promise<
    | {
        localHash: string;
        chapterSourceHash?: string;
        bookVolumeIds?: string[];
        bookChapterIds?: string[];
        listItemIds?: string[];
        dirty: boolean;
      }
    | undefined
  > {
    if (record.deleted || !record.ciphertextBase64) return undefined;

    if (record.kind === 'singleton') {
      if (record.itemId === 'settings') return this.applyRemoteSettings(record, existing);
      if (record.itemId === 'ai_models') return this.applyRemoteAIModels(record, existing);
      if (record.itemId === 'cover_history') return this.applyRemoteCoverHistory(record, existing);
      return undefined;
    }
    if (record.kind === 'book') return this.applyRemoteBook(record, existing);
    if (record.kind === 'memory') return this.applyRemoteMemory(record, existing);
    if (record.kind === 'chapter') return this.applyRemoteChapter(record, existing);
    return undefined;
  }

  private async isLocalChapterDirty(
    bookId: string,
    chapterId: string,
    existing: CloudVaultItemSyncState | undefined,
  ): Promise<boolean> {
    if (existing?.dirty) return true;
    const localParas = await this.adapter.loadChapterContent(bookId, chapterId);
    if (localParas === undefined) return false;
    if (existing?.localHash === undefined) return true;
    const localHash = await sha256HexString(
      canonicalStringify({ bookId, chapterId, paragraphs: localParas }),
    );
    return localHash !== existing.localHash;
  }

  private async revalidateChaptersOnBootstrap(
    existingList: CloudVaultItemSyncState[],
    excludedBookIds: ReadonlySet<string>,
  ): Promise<{
    updates: CloudVaultItemSyncState[];
    invalidatedCount: number;
    chaptersToInvalidate: Array<{ bookId: string; chapterId: string }>;
  }> {
    const updates: CloudVaultItemSyncState[] = [];
    const chaptersToInvalidate: Array<{ bookId: string; chapterId: string }> = [];
    let invalidatedCount = 0;

    for (const item of existingList) {
      if (
        item.kind !== 'chapter' ||
        item.deletedLocally ||
        !item.bookId ||
        excludedBookIds.has(item.bookId)
      ) {
        continue;
      }
      const dirty = await this.isLocalChapterDirty(item.bookId, item.itemId, item);
      updates.push({
        ...item,
        remoteNeedsFetch: true,
        dirty,
      });
      if (!dirty) {
        chaptersToInvalidate.push({ bookId: item.bookId, chapterId: item.itemId });
      }
      invalidatedCount += 1;
    }

    return { updates, invalidatedCount, chaptersToInvalidate };
  }

  private async deleteLocalBookCascade(
    bookId: string,
    existingList: ReadonlyArray<CloudVaultItemSyncState>,
    localBook?: Novel,
  ): Promise<void> {
    this.assertSessionActive();
    const targetBook = localBook ?? this.adapter.getBooks().find((b) => b.id === bookId);
    const localMemories = await this.adapter.getBookMemories(bookId);
    this.assertSessionActive();
    await this.adapter.deleteBook(bookId);
    for (const mem of localMemories) {
      this.assertSessionActive();
      await this.adapter.deleteMemory(bookId, mem.id);
    }
    const chapterIds = new Set<string>();
    for (const item of existingList) {
      if (item.kind === 'chapter' && item.bookId === bookId) {
        chapterIds.add(item.itemId);
      }
    }
    for (const chId of targetBook ? extractBookChapterIds(targetBook) : []) {
      chapterIds.add(chId);
    }
    for (const chId of chapterIds) {
      this.assertSessionActive();
      await this.adapter.deleteChapterContent(bookId, chId);
    }
  }

  private buildPreservedBookTombstoneMeta(
    tomb: CloudVaultItemMeta,
    existing: CloudVaultItemSyncState | undefined,
  ): CloudVaultItemSyncState {
    if (existing?.recreatedLocally) {
      return {
        ...existing,
        version: Math.max(existing.version, tomb.version),
        seq: Math.max(existing.seq, tomb.seq),
        dirty: true,
        deletedLocally: false,
        recreatedLocally: true,
      };
    }
    return toSyncState(tomb, {
      version: Math.max(existing?.version ?? 0, tomb.version),
      seq: Math.max(existing?.seq ?? 0, tomb.seq),
      etag: existing?.etag,
      localHash: existing?.localHash,
      bookVolumeIds: existing?.bookVolumeIds,
      bookChapterIds: existing?.bookChapterIds,
      memoriesHydrated: existing?.memoriesHydrated,
      chaptersReconciled: existing?.chaptersReconciled,
      confirmedDeleteSeq: existing?.confirmedDeleteSeq,
      recreatedLocally: true,
      dirty: true,
      deletedLocally: false,
    });
  }

  private async reconcileSingleBootstrapBookTombstone(
    tomb: CloudVaultItemMeta,
    bookId: string,
    localBook: Novel | undefined,
    existing: CloudVaultItemSyncState | undefined,
    existingList: ReadonlyArray<CloudVaultItemSyncState>,
  ): Promise<
    | { outcome: 'preserved'; meta: CloudVaultItemSyncState }
    | { outcome: 'deleted' | 'cleaned'; keysToRemove: string[] }
  > {
    const shouldPreserve =
      localBook !== undefined &&
      (Boolean(existing?.recreatedLocally) ||
        (!existing?.deletedLocally && getBookEffectiveLastEditedMs(localBook) > tomb.updatedAt));

    if (shouldPreserve) {
      return {
        outcome: 'preserved',
        meta: this.buildPreservedBookTombstoneMeta(tomb, existing),
      };
    }

    if (localBook) {
      await this.deleteLocalBookCascade(bookId, existingList, localBook);
    }
    const keysToRemove = existingList
      .filter((item) => item.bookId === bookId)
      .map((item) => item.vaultKey);
    return {
      outcome: localBook ? 'deleted' : 'cleaned',
      keysToRemove,
    };
  }

  private collectPreservedBookChildUpdates(
    existingList: ReadonlyArray<CloudVaultItemSyncState>,
    preservedBookIds: ReadonlySet<string>,
  ): CloudVaultItemSyncState[] {
    if (preservedBookIds.size === 0) return [];
    const updates: CloudVaultItemSyncState[] = [];
    for (const item of existingList) {
      if (
        item.kind !== 'book' &&
        item.bookId !== null &&
        preservedBookIds.has(item.bookId) &&
        !item.deletedLocally
      ) {
        updates.push({
          ...item,
          dirty: true,
          remoteNeedsFetch: false,
          recreatedLocally: true,
        });
      }
    }
    return updates;
  }

  private async reconcileBootstrapBookTombstones(
    bookTombstones: ReadonlyArray<CloudVaultItemMeta> | undefined,
    existingList: CloudVaultItemSyncState[],
    existingMap: ReadonlyMap<string, CloudVaultItemSyncState>,
    remoteBookIds: ReadonlySet<string>,
    metaUpdates: CloudVaultItemSyncState[],
  ): Promise<{
    deletedBookIds: Set<string>;
    preservedBookIds: Set<string>;
    handledBookIds: Set<string>;
    keysToRemove: string[];
  }> {
    const deletedBookIds = new Set<string>();
    const preservedBookIds = new Set<string>();
    const handledBookIds = new Set<string>();
    const keysToRemoveSet = new Set<string>();
    if (!bookTombstones || bookTombstones.length === 0) {
      return { deletedBookIds, preservedBookIds, handledBookIds, keysToRemove: [] };
    }

    const localBooksById = new Map(this.adapter.getBooks().map((b) => [b.id, b]));
    for (const tomb of bookTombstones) {
      const bookId = tomb.deleted ? (tomb.bookId ?? tomb.itemId) : '';
      if (!bookId || remoteBookIds.has(bookId)) continue;

      handledBookIds.add(bookId);
      const res = await this.reconcileSingleBootstrapBookTombstone(
        tomb,
        bookId,
        localBooksById.get(bookId),
        existingMap.get(cloudBookKey(bookId)),
        existingList,
      );
      if (res.outcome === 'preserved') {
        preservedBookIds.add(bookId);
        metaUpdates.push(res.meta);
        continue;
      }
      if (res.outcome === 'deleted') deletedBookIds.add(bookId);
      for (const key of res.keysToRemove) keysToRemoveSet.add(key);
    }

    // 若本地书籍因晚于墓碑编辑或撤销恢复而得以保留，将其既有子章节/记忆同步标记为脏重建，
    // 防止云端级联删除墓碑导致未改动的子条目被跳过而无法恢复。
    metaUpdates.push(...this.collectPreservedBookChildUpdates(existingList, preservedBookIds));

    return {
      deletedBookIds,
      preservedBookIds,
      handledBookIds,
      keysToRemove: [...keysToRemoveSet],
    };
  }

  private async reconcileRemoteBookDeletionsOnBootstrap(
    existingList: CloudVaultItemSyncState[],
    remoteBookIds: ReadonlySet<string>,
    excludedBookIds: ReadonlySet<string> = new Set(),
  ): Promise<{ deletedBookIds: Set<string>; keysToRemove: string[] }> {
    const deletedBookIds = new Set<string>();
    for (const item of existingList) {
      // 仅清理曾同步至云端（version > 0）且现已从完整 bootstrap 书籍清单消失的书籍；
      // 尚未上传的本地新书（无同步记录或 version === 0）以及撤销删除后待重建的书籍（recreatedLocally）完整保留待后续推送。
      if (
        item.kind === 'book' &&
        item.version > 0 &&
        !item.deletedLocally &&
        !item.recreatedLocally &&
        !remoteBookIds.has(item.itemId) &&
        !excludedBookIds.has(item.itemId)
      ) {
        deletedBookIds.add(item.itemId);
      }
    }

    for (const bookId of deletedBookIds) {
      await this.deleteLocalBookCascade(bookId, existingList);
    }

    const keysToRemove = existingList
      .filter((item) => item.bookId !== null && deletedBookIds.has(item.bookId))
      .map((item) => item.vaultKey);

    return { deletedBookIds, keysToRemove };
  }

  private async notifyInvalidatedChapters(
    targets: ReadonlyArray<{ bookId: string; chapterId: string }>,
  ): Promise<void> {
    for (const target of targets) {
      this.assertSessionActive();
      await this.adapter.invalidateChapterCache?.(target.bookId, target.chapterId);
    }
  }

  private async applyRecordIfActive(
    rec: CloudVaultItemRecord,
    existing: CloudVaultItemSyncState | undefined,
    metaUpdates: CloudVaultItemSyncState[],
    extraOverrides?: {
      memoriesHydrated?: boolean;
      chaptersReconciled?: boolean;
      remoteChapterIds?: string[] | undefined;
    },
  ): Promise<boolean> {
    this.assertSessionActive();
    if (existing?.deletedLocally) return false;
    const applied = await this.decryptAndApplyRecord(rec, existing);
    if (!applied) return false;
    metaUpdates.push(
      toSyncState(rec, {
        localHash: applied.localHash,
        chapterSourceHash: applied.chapterSourceHash,
        bookVolumeIds: applied.bookVolumeIds,
        bookChapterIds: applied.bookChapterIds,
        ...(extraOverrides && 'remoteChapterIds' in extraOverrides
          ? { remoteChapterIds: extraOverrides.remoteChapterIds }
          : existing?.remoteChapterIds !== undefined
            ? { remoteChapterIds: existing.remoteChapterIds }
            : {}),
        listItemIds: applied.listItemIds,
        dirty: applied.dirty,
        ...(extraOverrides?.memoriesHydrated !== undefined
          ? { memoriesHydrated: extraOverrides.memoriesHydrated }
          : {}),
        ...(extraOverrides?.chaptersReconciled !== undefined
          ? { chaptersReconciled: extraOverrides.chaptersReconciled }
          : {}),
      }),
    );
    return true;
  }

  /**
   * 新设备冷启动或游标过旧（resetRequired）时调用：
   * - 拉取 singletons + 书籍元数据（不急切下载章节正文），保留未同步本地编辑
   * - 对照远端书籍墓碑与完整远端书籍清单清理已删除书籍、本地章节与记忆，保留本地未上传新书及晚于墓碑编辑的书籍
   * - 若后端提供 `bookChapterCounts` / `bookMemoryCounts`，零记忆书直接标记 `memoriesHydrated = true`，零章节书直接标记 `chaptersReconciled = true, remoteChapterIds = []`
   * - 对已有设备的既有章节热缓存统一标记 `remoteNeedsFetch = true`，并在状态落盘后再通知页面重载
   */
  async bootstrapFromCloud(): Promise<CloudSyncPullResult> {
    this.assertSessionActive();
    const data = await this.api.bootstrap();
    const { existingList, existingMap } = await this.loadMetaSnapshot();
    const metaUpdates: CloudVaultItemSyncState[] = [];
    let appliedCount = 0;

    const remoteBookIds = new Set<string>();
    for (const rec of data.books) {
      if (!rec.deleted) remoteBookIds.add(rec.bookId ?? rec.itemId);
    }

    for (const rec of [...orderSingletonSettingsFirst(data.singletons), ...data.books]) {
      let bookOverride:
        | {
            memoriesHydrated?: boolean;
            chaptersReconciled?: boolean;
            remoteChapterIds?: string[] | undefined;
          }
        | undefined;
      if (rec.kind === 'book') {
        const bookId = rec.bookId ?? rec.itemId;
        const memCount =
          data.bookMemoryCounts !== undefined &&
          Object.prototype.hasOwnProperty.call(data.bookMemoryCounts, bookId)
            ? (data.bookMemoryCounts[bookId] ?? 0)
            : 0;
        const chCount =
          data.bookChapterCounts !== undefined &&
          Object.prototype.hasOwnProperty.call(data.bookChapterCounts, bookId)
            ? (data.bookChapterCounts[bookId] ?? 0)
            : 0;
        const memoriesHydrated = data.bookMemoryCounts !== undefined ? memCount === 0 : false;
        const zeroRemoteChapters = data.bookChapterCounts !== undefined && chCount === 0;
        bookOverride = {
          memoriesHydrated,
          chaptersReconciled: zeroRemoteChapters,
          remoteChapterIds: zeroRemoteChapters ? [] : undefined,
        };
      }
      if (
        await this.applyRecordIfActive(rec, existingMap.get(rec.key), metaUpdates, bookOverride)
      ) {
        appliedCount += 1;
      }
    }

    const tombstoneResult = await this.reconcileBootstrapBookTombstones(
      data.bookTombstones,
      existingList,
      existingMap,
      remoteBookIds,
      metaUpdates,
    );
    appliedCount += tombstoneResult.deletedBookIds.size;

    const reconciledDeletes = await this.reconcileRemoteBookDeletionsOnBootstrap(
      existingList,
      remoteBookIds,
      tombstoneResult.handledBookIds,
    );
    appliedCount += reconciledDeletes.deletedBookIds.size;

    const excludedFromRevalidate = new Set<string>([
      ...tombstoneResult.deletedBookIds,
      ...tombstoneResult.preservedBookIds,
      ...reconciledDeletes.deletedBookIds,
    ]);
    const revalidated = await this.revalidateChaptersOnBootstrap(
      existingList,
      excludedFromRevalidate,
    );
    metaUpdates.push(...revalidated.updates);

    const updatedKeys = new Set(metaUpdates.map((item) => item.vaultKey));
    const keysToRemove = [
      ...new Set([...tombstoneResult.keysToRemove, ...reconciledDeletes.keysToRemove]),
    ].filter((key) => !updatedKeys.has(key));

    await this.putMetaItemsChecked(metaUpdates);
    await this.deleteMetaItemsChecked(keysToRemove);
    this.knownAbsentChapterKeys.clear();
    // 必须在 remoteNeedsFetch = true 持久化提交之后再通知页面重载，避免读到旧状态
    await this.notifyInvalidatedChapters(revalidated.chaptersToInvalidate);

    return {
      latestSeq: data.latestSeq,
      appliedCount,
      invalidatedChapters: revalidated.invalidatedCount,
      storageUsedBytes: data.storageUsedBytes,
      bootstrapped: true,
    };
  }

  private async applyRemoteDeletion(change: CloudVaultItemMeta): Promise<void> {
    this.assertSessionActive();
    if (!change.bookId) return;
    if (change.kind === 'book') {
      await this.adapter.deleteBook(change.bookId);
    } else if (change.kind === 'chapter') {
      await this.adapter.deleteChapterContent(change.bookId, change.itemId);
    } else if (change.kind === 'memory') {
      await this.adapter.deleteMemory(change.bookId, change.itemId);
    }
  }

  private async applyRemoteChapterChange(
    change: CloudVaultItemMeta,
    existing: CloudVaultItemSyncState | undefined,
  ): Promise<{
    meta: CloudVaultItemSyncState;
    invalidateChapter?: { bookId: string; chapterId: string };
    applied: number;
    invalidated: number;
  }> {
    this.assertSessionActive();
    const dirty = change.bookId
      ? await this.isLocalChapterDirty(change.bookId, change.itemId, existing)
      : (existing?.dirty ?? false);

    // 保留已应用本地基线 `version`、`etag`、`ciphertextSha256` 与正文结构指纹 `chapterSourceHash`，
    // 远端新版本号写入 `remoteVersion`，绝不把尚未下载的新密文摘要误当成已应用基线。
    return {
      meta: toSyncState(change, {
        version: existing?.version ?? 0,
        remoteVersion: change.version,
        etag: existing?.etag,
        ciphertextSha256: existing?.ciphertextSha256,
        localHash: existing?.localHash,
        chapterSourceHash: existing?.chapterSourceHash,
        remoteNeedsFetch: true,
        dirty,
      }),
      ...(!dirty && change.bookId
        ? { invalidateChapter: { bookId: change.bookId, chapterId: change.itemId } }
        : {}),
      applied: 0,
      invalidated: 1,
    };
  }

  private async fetchAndApplyRemoteItem(
    change: CloudVaultItemMeta,
    existing: CloudVaultItemSyncState | undefined,
  ): Promise<{ meta: CloudVaultItemSyncState | null; applied: number; invalidated: number }> {
    this.assertSessionActive();
    const fetched = await this.api.getItem(change.key, existing?.etag);
    this.assertSessionActive();
    if (fetched.status === 'ok') {
      const applied = await this.decryptAndApplyRecord(fetched.item, existing);
      return {
        meta: toSyncState(fetched.item, {
          etag: fetched.etag,
          localHash: applied?.localHash,
          chapterSourceHash: applied?.chapterSourceHash,
          bookVolumeIds: applied?.bookVolumeIds,
          bookChapterIds: applied?.bookChapterIds,
          remoteChapterIds: existing?.remoteChapterIds,
          listItemIds: applied?.listItemIds,
          dirty: applied?.dirty ?? false,
          memoriesHydrated: existing?.memoriesHydrated,
          chaptersReconciled: existing?.chaptersReconciled,
        }),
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

  private resolveConfirmedDeleteReplay(
    change: CloudVaultItemMeta,
    bookMeta: CloudVaultItemSyncState | undefined,
    existing: CloudVaultItemSyncState | undefined,
  ): {
    meta: CloudVaultItemSyncState | null;
    removeKey?: string;
    applied: number;
    invalidated: number;
  } {
    if (bookMeta?.recreatedLocally || existing?.recreatedLocally) {
      // 本设备删云后已被用户撤销恢复：忽略旧删除事件的回放，并同步服务端墓碑版本号供随后重推使用
      if (change.kind === 'book' && bookMeta) {
        return {
          meta: {
            ...bookMeta,
            version: Math.max(bookMeta.version, change.version),
            seq: Math.max(bookMeta.seq, change.seq),
          },
          applied: 0,
          invalidated: 0,
        };
      }
      return { meta: null, applied: 0, invalidated: 0 };
    }
    // 未撤销恢复：本地已删除完毕，待回放到对应条目时顺手清理已确认删除水印
    return { meta: null, removeKey: change.key, applied: 0, invalidated: 0 };
  }

  private async handleRemoteDeletionChange(
    change: CloudVaultItemMeta,
    existing: CloudVaultItemSyncState | undefined,
  ): Promise<{
    meta: CloudVaultItemSyncState | null;
    removeKey?: string;
    applied: number;
    invalidated: number;
  }> {
    const targetBookId = change.kind === 'book' ? change.itemId : change.bookId;
    const bookMeta = targetBookId
      ? change.kind === 'book'
        ? existing
        : await CloudVaultMetaService.getItem(cloudBookKey(targetBookId))
      : undefined;
    this.assertSessionActive();

    const confirmedDeleteSeq = bookMeta?.confirmedDeleteSeq ?? existing?.confirmedDeleteSeq;
    if (confirmedDeleteSeq !== undefined && change.seq <= confirmedDeleteSeq) {
      return this.resolveConfirmedDeleteReplay(change, bookMeta, existing);
    }

    // 若本地已持有比该墓碑更高版本的活跃记录（例如已重建并推送成功），忽略旧版本墓碑回放
    if (
      existing &&
      !existing.deletedLocally &&
      existing.confirmedDeleteSeq === undefined &&
      change.version <= existing.version
    ) {
      return { meta: null, applied: 0, invalidated: 0 };
    }

    await this.applyRemoteDeletion(change);
    return { meta: null, removeKey: change.key, applied: 1, invalidated: 0 };
  }

  private async applyRemoteChange(change: CloudVaultItemMeta): Promise<{
    meta: CloudVaultItemSyncState | null;
    removeKey?: string;
    invalidateChapter?: { bookId: string; chapterId: string };
    applied: number;
    invalidated: number;
  }> {
    this.assertSessionActive();
    const existing = await CloudVaultMetaService.getItem(change.key);
    this.assertSessionActive();

    if (change.deleted) {
      return this.handleRemoteDeletionChange(change, existing);
    }

    // 本地待删除墓碑尚未推云前，不被旧远端记录复活
    if (existing?.deletedLocally) {
      return { meta: null, applied: 0, invalidated: 0 };
    }

    const knownVersion = Math.max(existing?.version ?? 0, existing?.remoteVersion ?? 0);
    if (existing && knownVersion >= change.version && !existing.remoteNeedsFetch) {
      return {
        meta: { ...existing, seq: change.seq, updatedAt: change.updatedAt },
        applied: 0,
        invalidated: 0,
      };
    }

    if (change.kind === 'chapter') {
      return this.applyRemoteChapterChange(change, existing);
    }

    // singleton / book / memory 轻量元数据直接拉取并在保留本地改动前提下合并
    return this.fetchAndApplyRemoteItem(change, existing);
  }

  private async applyRemoteChapterIdsDelta(
    metaUpdates: CloudVaultItemSyncState[],
    deltaByBook: ReadonlyMap<string, { added: Set<string>; removed: Set<string> }>,
  ): Promise<void> {
    if (deltaByBook.size === 0) return;
    const updateIndexByKey = new Map<string, number>();
    metaUpdates.forEach((item, idx) => updateIndexByKey.set(item.vaultKey, idx));

    for (const [bookId, delta] of deltaByBook.entries()) {
      const bookKey = cloudBookKey(bookId);
      const pendingIdx = updateIndexByKey.get(bookKey);
      const currentBookMeta =
        pendingIdx !== undefined
          ? metaUpdates[pendingIdx]
          : await CloudVaultMetaService.getItem(bookKey);
      this.assertSessionActive();
      if (
        !currentBookMeta ||
        currentBookMeta.deletedLocally ||
        !Array.isArray(currentBookMeta.remoteChapterIds)
      ) {
        continue;
      }
      const nextSet = new Set(currentBookMeta.remoteChapterIds);
      let changed = false;
      for (const chId of delta.added) {
        if (!nextSet.has(chId)) {
          nextSet.add(chId);
          changed = true;
        }
      }
      for (const chId of delta.removed) {
        if (nextSet.delete(chId)) {
          changed = true;
        }
      }
      if (!changed) continue;
      const updatedBookMeta: CloudVaultItemSyncState = {
        ...currentBookMeta,
        remoteChapterIds: [...nextSet],
      };
      if (pendingIdx !== undefined) {
        metaUpdates[pendingIdx] = updatedBookMeta;
      } else {
        updateIndexByKey.set(bookKey, metaUpdates.length);
        metaUpdates.push(updatedBookMeta);
      }
    }
  }

  /**
   * 基于单调 `seq` 拉取远端增量变更：
   * - singleton / book / memory 立即拉取并在保留本地未同步修改前提下合并
   * - chapter 保留本地基线 version、记录 remoteVersion 与 remoteNeedsFetch，并在持久化后触发页面重载
   * - 墓碑条目同步清理本地记录
   */
  async pullChanges(sinceSeq: number): Promise<CloudSyncPullResult> {
    let cursor = sinceSeq;
    let latestSeq = sinceSeq;
    let appliedCount = 0;
    let invalidatedChapters = 0;

    while (true) {
      this.assertSessionActive();
      const page = await this.api.getChanges(cursor, 500);
      this.assertSessionActive();
      if (page.resetRequired) {
        return this.bootstrapFromCloud();
      }
      latestSeq = Math.max(latestSeq, page.latestSeq);

      const metaUpdates: CloudVaultItemSyncState[] = [];
      const keysToRemove: string[] = [];
      const chaptersToInvalidate: Array<{ bookId: string; chapterId: string }> = [];
      const chapterDeltaByBook = new Map<string, { added: Set<string>; removed: Set<string> }>();
      for (const change of orderSingletonSettingsFirst(page.changes)) {
        cursor = Math.max(cursor, change.seq);
        const outcome = await this.applyRemoteChange(change);
        if (outcome.meta) metaUpdates.push(outcome.meta);
        if (outcome.removeKey) keysToRemove.push(outcome.removeKey);
        if (outcome.invalidateChapter) chaptersToInvalidate.push(outcome.invalidateChapter);
        if (change.kind === 'chapter' && change.bookId) {
          const entry = chapterDeltaByBook.get(change.bookId) ?? {
            added: new Set<string>(),
            removed: new Set<string>(),
          };
          if (change.deleted) {
            entry.added.delete(change.itemId);
            entry.removed.add(change.itemId);
          } else {
            entry.removed.delete(change.itemId);
            entry.added.add(change.itemId);
          }
          chapterDeltaByBook.set(change.bookId, entry);
        }
        appliedCount += outcome.applied;
        invalidatedChapters += outcome.invalidated;
      }

      await this.applyRemoteChapterIdsDelta(metaUpdates, chapterDeltaByBook);
      await this.putMetaItemsChecked(metaUpdates);
      await this.deleteMetaItemsChecked(keysToRemove);
      // 必须在 remoteNeedsFetch = true 提交至 IndexedDB 后再通知页面重载
      await this.notifyInvalidatedChapters(chaptersToInvalidate);
      if (!page.hasMore || page.changes.length === 0) {
        break;
      }
    }

    this.knownAbsentChapterKeys.clear();
    return { latestSeq, appliedCount, invalidatedChapters };
  }

  private async isChapterPendingIncomplete(bookId: string, chapterId: string): Promise<boolean> {
    const incomplete = await CloudVaultMetaService.getIncompleteBook(bookId);
    if (!incomplete) return false;
    if (incomplete.ownerUserId && incomplete.ownerUserId !== this.userId) return false;
    return incomplete.pendingChapterIds.includes(chapterId);
  }

  private isChapterKnownAbsentFromBookMeta(
    bookMeta: CloudVaultItemSyncState | undefined,
    chapterId: string,
    hasLocalCached: boolean,
  ): boolean {
    if (hasLocalCached && (!bookMeta || bookMeta.version === 0 || bookMeta.recreatedLocally)) {
      return true;
    }
    if (!bookMeta || bookMeta.version <= 0 || bookMeta.recreatedLocally) {
      return false;
    }
    if (bookMeta.chaptersReconciled === false) {
      return false;
    }
    if (Array.isArray(bookMeta.remoteChapterIds)) {
      return !bookMeta.remoteChapterIds.includes(chapterId);
    }
    return Array.isArray(bookMeta.bookChapterIds) && !bookMeta.bookChapterIds.includes(chapterId);
  }

  private async canSkipRemoteChapterFetch(params: {
    key: string;
    bookId: string;
    chapterId: string;
    meta: CloudVaultItemSyncState | undefined;
    hasLocalCached: boolean;
    forceRemote: boolean;
    pendingIncomplete: boolean;
  }): Promise<boolean> {
    if (params.forceRemote || params.meta?.remoteNeedsFetch || params.pendingIncomplete) {
      return false;
    }
    if (!params.hasLocalCached && this.knownAbsentChapterKeys.has(params.key)) {
      return true;
    }
    if (params.meta) return false;
    const bookMeta = await CloudVaultMetaService.getItem(cloudBookKey(params.bookId));
    this.assertSessionActive();
    return this.isChapterKnownAbsentFromBookMeta(bookMeta, params.chapterId, params.hasLocalCached);
  }

  private async recordChapterNotFound(params: {
    key: string;
    bookId: string;
    chapterId: string;
    meta: CloudVaultItemSyncState | undefined;
    hasLocalCached: boolean;
    pendingIncomplete: boolean;
  }): Promise<void> {
    if (params.meta) {
      const { remoteVersion: _rv, ...cleanedMeta } = params.meta;
      await this.putMetaItemsChecked([{ ...cleanedMeta, remoteNeedsFetch: false }]);
    } else if (params.hasLocalCached) {
      // 本地已有正文但远端尚未建档：落盘 version=0 已核验状态，避免后续高频读取（如翻译工具循环）重复触发 404
      await this.putMetaItemsChecked([
        {
          key: cloudMetaItemStoreKey(params.key),
          vaultKey: params.key,
          kind: 'chapter',
          bookId: params.bookId,
          itemId: params.chapterId,
          version: 0,
          seq: 0,
          remoteNeedsFetch: false,
          dirty: true,
          deletedLocally: false,
          updatedAt: Date.now(),
        },
      ]);
    }
    if (!params.hasLocalCached && !params.pendingIncomplete) {
      this.knownAbsentChapterKeys.add(params.key);
    }
  }

  /**
   * 按章按需懒加载：若本地热缓存缺失或已被标记 `remoteNeedsFetch`，从远端拉取（附带 ETag）并合并写入本地缓存；
   * 对确定尚未入云的本地章节直接短路，并在 404 后记录已核验状态避免重复打网。
   */
  async fetchChapterOnDemand(
    bookId: string,
    chapterId: string,
    options?: { forceRemote?: boolean },
  ): Promise<Paragraph[] | undefined> {
    this.assertSessionActive();
    const key = cloudChapterKey(bookId, chapterId);
    const meta = await CloudVaultMetaService.getItem(key);
    const localCached = await this.adapter.loadChapterContent(bookId, chapterId);

    const forceRemote = options?.forceRemote === true;
    if (!forceRemote && localCached && meta && !meta.remoteNeedsFetch) {
      return localCached;
    }

    const pendingIncomplete = await this.isChapterPendingIncomplete(bookId, chapterId);
    this.assertSessionActive();
    const hasLocalCached = localCached !== undefined;
    if (
      await this.canSkipRemoteChapterFetch({
        key,
        bookId,
        chapterId,
        meta,
        hasLocalCached,
        forceRemote,
        pendingIncomplete,
      })
    ) {
      return localCached;
    }

    this.assertSessionActive();
    const res = await this.api.getItem(key, meta?.etag);
    this.assertSessionActive();
    if (res.status === 'not_modified') {
      this.knownAbsentChapterKeys.delete(key);
      if (meta) {
        const { remoteVersion: _rv, ...cleanedMeta } = meta;
        await this.putMetaItemsChecked([{ ...cleanedMeta, remoteNeedsFetch: false }]);
      }
      if (hasLocalCached) {
        await CloudVaultMetaService.markIncompleteChapterHydrated(bookId, chapterId, this.userId);
      }
      return localCached;
    }
    if (res.status === 'not_found') {
      await this.recordChapterNotFound({
        key,
        bookId,
        chapterId,
        meta,
        hasLocalCached,
        pendingIncomplete,
      });
      return localCached;
    }

    this.knownAbsentChapterKeys.delete(key);
    const applied = await this.decryptAndApplyRecord(res.item, meta);
    await this.putMetaItemsChecked([
      toSyncState(res.item, {
        etag: res.etag,
        localHash: applied?.localHash,
        chapterSourceHash: applied?.chapterSourceHash,
        remoteNeedsFetch: false,
        dirty: applied?.dirty ?? false,
      }),
    ]);
    await CloudVaultMetaService.markIncompleteChapterHydrated(bookId, chapterId, this.userId);
    return this.adapter.loadChapterContent(bookId, chapterId);
  }

  private async resolveExistingChapterIds(
    bookId: string,
    chapterIds: readonly string[],
    precomputed?: ReadonlySet<string>,
  ): Promise<ReadonlySet<string>> {
    if (precomputed) return precomputed;
    if (this.adapter.getExistingChapterContentIds) {
      return this.adapter.getExistingChapterContentIds(chapterIds);
    }
    const existing = new Set<string>();
    for (const chId of chapterIds) {
      const content = await this.adapter.loadChapterContent(bookId, chId);
      if (content !== undefined) {
        existing.add(chId);
      }
    }
    return existing;
  }

  private isLocalChapterUpToDateWithRemoteMeta(
    localMeta: CloudVaultItemSyncState | undefined,
    remoteMeta: CloudVaultItemMeta,
  ): boolean {
    if (!localMeta || localMeta.deletedLocally || localMeta.version <= 0) return false;
    if (localMeta.version !== remoteMeta.version) return false;
    if (localMeta.ciphertextSha256 && remoteMeta.ciphertextSha256) {
      return localMeta.ciphertextSha256 === remoteMeta.ciphertextSha256;
    }
    if (localMeta.etag) {
      const expectedEtag = makeCanonicalVaultEtag(remoteMeta.version, remoteMeta.ciphertextSha256);
      if (expectedEtag && localMeta.etag !== expectedEtag) {
        return false;
      }
    }
    return true;
  }

  private async persistBookRemoteChapterIds(
    bookId: string,
    remoteChapterIds: string[],
    fallbackBookMeta?: CloudVaultItemSyncState,
  ): Promise<void> {
    const bookKey = cloudBookKey(bookId);
    const latest = (await CloudVaultMetaService.getItem(bookKey)) ?? fallbackBookMeta;
    this.assertSessionActive();
    if (!latest || latest.deletedLocally) return;
    await this.putMetaItemsChecked([{ ...latest, remoteChapterIds }]);
  }

  /**
   * 轻量查询某本书在云端实际活跃存在的章节列表（仅元数据，1 次请求），并持久化到 `bookMeta.remoteChapterIds`。
   * 若服务端不支持 `/chapters`（404），返回 `null` 供调用方回退保守判断。
   */
  async refreshBookRemoteChapterIds(bookId: string): Promise<string[] | null> {
    this.assertSessionActive();
    try {
      const remoteChapters = await this.api.listBookChapters(bookId);
      this.assertSessionActive();
      const activeIds = remoteChapters.filter((ch) => !ch.deleted).map((ch) => ch.itemId);
      await this.persistBookRemoteChapterIds(bookId, activeIds);
      return activeIds;
    } catch (err) {
      if (err instanceof CloudApiError && err.status === 404) {
        return null;
      }
      throw err;
    }
  }

  private async prepareFetchedChaptersBatch(
    bookId: string,
    records: ReadonlyArray<CloudVaultItemRecord>,
    metaMap: ReadonlyMap<string, CloudVaultItemSyncState>,
    existingLocalIds: ReadonlySet<string>,
  ): Promise<{
    verifiedIds: string[];
    chaptersToSave: Array<{ chapterId: string; paragraphs: Paragraph[] }>;
    pendingMetaEntries: Array<{
      rec: CloudVaultItemRecord;
      chapterId: string;
      finalParagraphs: Paragraph[];
      remoteHash: string;
      remoteSourceHash: string;
      dirty: boolean;
      needsWrite: boolean;
    }>;
  }> {
    const verifiedIds: string[] = [];
    const chaptersToSave: Array<{ chapterId: string; paragraphs: Paragraph[] }> = [];
    const pendingMetaEntries: Array<{
      rec: CloudVaultItemRecord;
      chapterId: string;
      finalParagraphs: Paragraph[];
      remoteHash: string;
      remoteSourceHash: string;
      dirty: boolean;
      needsWrite: boolean;
    }> = [];

    for (const rec of records) {
      if (rec.kind !== 'chapter' || !rec.bookId) continue;
      if (rec.deleted || !rec.ciphertextBase64) {
        if (!existingLocalIds.has(rec.itemId)) verifiedIds.push(rec.itemId);
        continue;
      }
      const existing = metaMap.get(rec.key);
      const remote = await this.decryptRecordPayload<CloudChapterPayload>(rec);
      const remoteHash = await sha256HexString(canonicalStringify(remote));
      const remoteSourceHash = await computeChapterSourceHash(remote.paragraphs);

      let finalParagraphs = remote.paragraphs;
      let dirty = false;
      let needsWrite = true;
      let matchedLocalHash: string | undefined;

      if (existingLocalIds.has(rec.itemId)) {
        const localParas = await this.adapter.loadChapterContent(bookId, rec.itemId);
        if (localParas !== undefined) {
          const reconciled = await this.reconcileLocalChapterWithRemote(
            bookId,
            rec.itemId,
            localParas,
            remote.paragraphs,
            remoteHash,
            remoteSourceHash,
            existing,
          );
          finalParagraphs = reconciled.finalParagraphs;
          needsWrite = reconciled.needsWrite;
          dirty = reconciled.dirty;
          matchedLocalHash = reconciled.localHash;
        }
      }

      if (needsWrite) {
        chaptersToSave.push({ chapterId: rec.itemId, paragraphs: finalParagraphs });
      }
      pendingMetaEntries.push({
        rec,
        chapterId: rec.itemId,
        finalParagraphs,
        remoteHash: matchedLocalHash ?? remoteHash,
        remoteSourceHash,
        dirty,
        needsWrite,
      });
    }

    return { verifiedIds, chaptersToSave, pendingMetaEntries };
  }

  private async saveChaptersToAdapter(
    bookId: string,
    chaptersToSave: ReadonlyArray<{ chapterId: string; paragraphs: Paragraph[] }>,
  ): Promise<Map<string, Paragraph[]> | undefined> {
    if (chaptersToSave.length === 0) return undefined;
    if (this.adapter.saveChapterContentsBatch) {
      const res = await this.adapter.saveChapterContentsBatch(bookId, chaptersToSave);
      return res instanceof Map ? res : undefined;
    }
    for (const ch of chaptersToSave) {
      this.assertSessionActive();
      await this.adapter.saveChapterContent(bookId, ch.chapterId, ch.paragraphs);
    }
    return undefined;
  }

  private async applyFetchedChaptersBatch(
    bookId: string,
    records: ReadonlyArray<CloudVaultItemRecord>,
    metaMap: ReadonlyMap<string, CloudVaultItemSyncState>,
    existingLocalIds: ReadonlySet<string>,
  ): Promise<{ hydratedIds: string[]; verifiedIds: string[] }> {
    const { verifiedIds, chaptersToSave, pendingMetaEntries } =
      await this.prepareFetchedChaptersBatch(bookId, records, metaMap, existingLocalIds);

    this.assertSessionActive();
    const normalizedSavedMap = await this.saveChaptersToAdapter(bookId, chaptersToSave);

    const hydratedIds: string[] = [];
    const metaUpdates: CloudVaultItemSyncState[] = [];
    for (const item of pendingMetaEntries) {
      let localHash = item.remoteHash;
      if (!item.dirty && item.needsWrite) {
        const storedParas =
          normalizedSavedMap?.get(item.chapterId) ??
          (this.adapter.saveChapterContentsBatch
            ? item.finalParagraphs
            : ((await this.adapter.loadChapterContent(bookId, item.chapterId)) ??
              item.finalParagraphs));
        localHash = await sha256HexString(
          canonicalStringify({ bookId, chapterId: item.chapterId, paragraphs: storedParas }),
        );
      }
      metaUpdates.push(
        toSyncState(item.rec, {
          localHash,
          chapterSourceHash: item.remoteSourceHash,
          remoteNeedsFetch: false,
          dirty: item.dirty,
        }),
      );
      this.knownAbsentChapterKeys.delete(item.rec.key);
      hydratedIds.push(item.chapterId);
      verifiedIds.push(item.chapterId);
    }

    await this.putMetaItemsChecked(metaUpdates);
    return { hydratedIds, verifiedIds };
  }

  private async fallbackFetchChaptersIndividually(
    book: Novel,
    chapterIds: readonly string[],
    onProgress?: (progress: { completed: number; total: number }) => void,
    completedOffset = 0,
    totalCount = chapterIds.length,
  ): Promise<{ hydratedIds: string[]; verifiedIds: string[] }> {
    const hydratedIds: string[] = [];
    const verifiedIds: string[] = [];
    let completed = completedOffset;
    for (const chapterId of chapterIds) {
      this.assertSessionActive();
      const fetched = await this.fetchChapterOnDemand(book.id, chapterId, { forceRemote: true });
      this.assertSessionActive();
      if (fetched === undefined) {
        throw new Error(
          `未能从云端获取书籍「${book.title}」的章节正文（${chapterId}），为避免生成残缺备份或覆盖远端数据已中止操作`,
        );
      }
      hydratedIds.push(chapterId);
      verifiedIds.push(chapterId);
      completed += 1;
      onProgress?.({ completed, total: totalCount });
    }
    return { hydratedIds, verifiedIds };
  }

  private async runLegacyChapterExportFallback(
    book: Novel,
    bookChapterIds: readonly string[],
    existingLocalIds: ReadonlySet<string>,
    bookMeta: CloudVaultItemSyncState | undefined,
    metaMap: ReadonlyMap<string, CloudVaultItemSyncState>,
    incompletePendingIds: ReadonlySet<string> | undefined,
    onProgress?: (progress: { completed: number; total: number }) => void,
  ): Promise<HydrateBookChaptersForExportResult> {
    const bookSynced = Boolean(bookMeta && bookMeta.version > 0 && !bookMeta.deletedLocally);
    const fallbackIds: string[] = [];
    for (const chId of bookChapterIds) {
      const chMeta = metaMap.get(cloudChapterKey(book.id, chId));
      if (
        chMeta?.remoteNeedsFetch ||
        incompletePendingIds?.has(chId) ||
        (bookSynced && !existingLocalIds.has(chId))
      ) {
        fallbackIds.push(chId);
      }
    }
    if (fallbackIds.length === 0) {
      return { hydratedChapterIds: [], verifiedCompleteChapterIds: [] };
    }
    onProgress?.({ completed: 0, total: fallbackIds.length });
    const res = await this.fallbackFetchChaptersIndividually(book, fallbackIds, onProgress);
    return {
      hydratedChapterIds: res.hydratedIds,
      verifiedCompleteChapterIds: res.verifiedIds,
    };
  }

  private buildUpToDateChapterMetaClear(
    localMeta: CloudVaultItemSyncState | undefined,
    remoteMeta: CloudVaultItemMeta,
  ): CloudVaultItemSyncState | null {
    if (!localMeta) return null;
    const canonicalEtag = makeCanonicalVaultEtag(remoteMeta.version, remoteMeta.ciphertextSha256);
    const needsUpdate =
      localMeta.remoteNeedsFetch ||
      (!localMeta.ciphertextSha256 && Boolean(remoteMeta.ciphertextSha256)) ||
      (!localMeta.etag && Boolean(canonicalEtag));
    if (!needsUpdate) return null;
    const { remoteVersion: _rv, ...cleaned } = localMeta;
    return {
      ...cleaned,
      remoteNeedsFetch: false,
      ...(remoteMeta.ciphertextSha256 ? { ciphertextSha256: remoteMeta.ciphertextSha256 } : {}),
      ...(canonicalEtag ? { etag: canonicalEtag } : {}),
    };
  }

  private planExportChapterFetches(
    bookId: string,
    bookChapterIds: readonly string[],
    existingLocalIds: ReadonlySet<string>,
    metaMap: ReadonlyMap<string, CloudVaultItemSyncState>,
    remoteById: ReadonlyMap<string, CloudVaultItemMeta>,
    incompletePendingIds: ReadonlySet<string> | undefined,
  ): {
    keysToFetch: string[];
    metaClears: CloudVaultItemSyncState[];
    verifiedCompleteChapterIds: string[];
  } {
    const candidateSet = new Set<string>(bookChapterIds);
    if (incompletePendingIds) {
      for (const chId of incompletePendingIds) candidateSet.add(chId);
    }
    const bookChapterSet = new Set(bookChapterIds);
    const keysToFetch: string[] = [];
    const metaClears: CloudVaultItemSyncState[] = [];
    const verifiedCompleteChapterIds: string[] = [];

    for (const chId of candidateSet) {
      const localMeta = metaMap.get(cloudChapterKey(bookId, chId));
      const remoteMeta = remoteById.get(chId);

      // 不在书籍当前目录中的残留 pending 项或云端本就不存在的空白章：直接视为已核验完成，不再打 404
      if (!bookChapterSet.has(chId) || !remoteMeta) {
        verifiedCompleteChapterIds.push(chId);
        if (localMeta?.remoteNeedsFetch) {
          const { remoteVersion: _rv, ...cleaned } = localMeta;
          metaClears.push({ ...cleaned, remoteNeedsFetch: false });
        }
        continue;
      }

      if (
        existingLocalIds.has(chId) &&
        this.isLocalChapterUpToDateWithRemoteMeta(localMeta, remoteMeta)
      ) {
        verifiedCompleteChapterIds.push(chId);
        const cleared = this.buildUpToDateChapterMetaClear(localMeta, remoteMeta);
        if (cleared) metaClears.push(cleared);
        continue;
      }

      keysToFetch.push(remoteMeta.key);
    }

    return { keysToFetch, metaClears, verifiedCompleteChapterIds };
  }

  private async downloadExportChaptersInBatches(
    book: Novel,
    keysToFetch: readonly string[],
    metaMap: ReadonlyMap<string, CloudVaultItemSyncState>,
    existingLocalIds: ReadonlySet<string>,
    onProgress?: (progress: { completed: number; total: number }) => void,
  ): Promise<{ hydratedChapterIds: string[]; verifiedCompleteChapterIds: string[] }> {
    const hydratedChapterIds: string[] = [];
    const verifiedCompleteChapterIds: string[] = [];
    const totalToFetch = keysToFetch.length;
    if (totalToFetch === 0) {
      return { hydratedChapterIds, verifiedCompleteChapterIds };
    }

    onProgress?.({ completed: 0, total: totalToFetch });
    const pendingKeys = [...keysToFetch];
    let completed = 0;

    while (pendingKeys.length > 0) {
      this.assertSessionActive();
      const chunk = pendingKeys.splice(0, MAX_BATCH_OPS);
      const batchRes = await this.api.batchGetItems(chunk);
      this.assertSessionActive();

      if (!batchRes.supported) {
        const remainingIds = [...chunk, ...pendingKeys].map((k) => k.split(':')[2]!);
        const fallback = await this.fallbackFetchChaptersIndividually(
          book,
          remainingIds,
          onProgress,
          completed,
          totalToFetch,
        );
        hydratedChapterIds.push(...fallback.hydratedIds);
        verifiedCompleteChapterIds.push(...fallback.verifiedIds);
        break;
      }

      const applied = await this.applyFetchedChaptersBatch(
        book.id,
        batchRes.items,
        metaMap,
        existingLocalIds,
      );
      hydratedChapterIds.push(...applied.hydratedIds);
      verifiedCompleteChapterIds.push(...applied.verifiedIds);

      for (const missingKey of batchRes.missingKeys) {
        const missingId = missingKey.split(':')[2];
        if (missingId) verifiedCompleteChapterIds.push(missingId);
      }

      completed += batchRes.items.length + batchRes.missingKeys.length;
      onProgress?.({ completed: Math.min(completed, totalToFetch), total: totalToFetch });

      if (!batchRes.truncatedKeys?.length) continue;
      if (batchRes.items.length === 0 && batchRes.missingKeys.length === 0) {
        // 单条超大密文超过批响应内联预算或异常无进展时，对截断键降级单条拉取避免死循环
        const truncatedIds = batchRes.truncatedKeys.map((k) => k.split(':')[2]!);
        const fallback = await this.fallbackFetchChaptersIndividually(
          book,
          truncatedIds,
          onProgress,
          completed,
          totalToFetch,
        );
        hydratedChapterIds.push(...fallback.hydratedIds);
        verifiedCompleteChapterIds.push(...fallback.verifiedIds);
        completed += fallback.hydratedIds.length;
      } else {
        pendingKeys.unshift(...batchRes.truncatedKeys);
      }
    }

    return { hydratedChapterIds, verifiedCompleteChapterIds };
  }

  /**
   * 导出/切走前批量补齐单本书的云端章节正文：
   * - 先调 1 次 `GET /v1/vault/books/:bookId/chapters` 拿到云端活跃章节清单；
   * - 跳过云端不存在的空章、跳过本地已有且版本/摘要一致的章（仅清理 `remoteNeedsFetch`）；
   * - 其余缺失或版本落后的章走 `POST /v1/vault/batch-get`（单批最多 50 章，处理 `truncatedKeys`）批量拉取与批量写盘；
   * - 若服务端返回 404 不支持 `/chapters` 或 `/batch-get`，自动降级至单条 `fetchChapterOnDemand`。
   */
  async hydrateBookChaptersForExport(
    book: Novel,
    options: HydrateBookChaptersForExportOptions,
  ): Promise<HydrateBookChaptersForExportResult> {
    this.assertSessionActive();
    const { metaMap, incompletePendingIds, onProgress } = options;
    const bookChapterIds = extractBookChapterIds(book);
    const existingLocalIds = await this.resolveExistingChapterIds(
      book.id,
      bookChapterIds,
      options.existingLocalChapterIds,
    );
    const bookMeta = metaMap.get(cloudBookKey(book.id));

    let remoteChapters: CloudVaultItemMeta[] | null = null;
    try {
      remoteChapters = await this.api.listBookChapters(book.id);
      this.assertSessionActive();
    } catch (err) {
      if (err instanceof CloudApiError && err.status === 404) {
        remoteChapters = null;
      } else {
        throw err;
      }
    }

    if (remoteChapters === null) {
      return this.runLegacyChapterExportFallback(
        book,
        bookChapterIds,
        existingLocalIds,
        bookMeta,
        metaMap,
        incompletePendingIds,
        onProgress,
      );
    }

    const remoteById = new Map(
      remoteChapters.filter((ch) => !ch.deleted).map((ch) => [ch.itemId, ch]),
    );
    const remoteChapterIds = [...remoteById.keys()];
    await this.persistBookRemoteChapterIds(book.id, remoteChapterIds, bookMeta);

    const plan = this.planExportChapterFetches(
      book.id,
      bookChapterIds,
      existingLocalIds,
      metaMap,
      remoteById,
      incompletePendingIds,
    );
    await this.putMetaItemsChecked(plan.metaClears);

    const fetched = await this.downloadExportChaptersInBatches(
      book,
      plan.keysToFetch,
      metaMap,
      existingLocalIds,
      onProgress,
    );
    const verifiedCompleteChapterIds = [
      ...plan.verifiedCompleteChapterIds,
      ...fetched.verifiedCompleteChapterIds,
    ];

    if (verifiedCompleteChapterIds.length > 0) {
      await CloudVaultMetaService.markIncompleteChaptersHydrated(
        book.id,
        verifiedCompleteChapterIds,
        this.userId,
      );
    }

    return {
      hydratedChapterIds: fetched.hydratedChapterIds,
      remoteChapterIds,
      verifiedCompleteChapterIds,
    };
  }

  private async reconcileRemoteMemoryDeletions(
    bookId: string,
    existingList: CloudVaultItemSyncState[],
    remoteMemoryKeys: ReadonlySet<string>,
  ): Promise<string[]> {
    const keysToRemove: string[] = [];
    for (const item of existingList) {
      if (
        item.kind === 'memory' &&
        item.bookId === bookId &&
        item.version > 0 &&
        !item.deletedLocally &&
        !remoteMemoryKeys.has(item.vaultKey)
      ) {
        this.assertSessionActive();
        await this.adapter.deleteMemory(bookId, item.itemId);
        keysToRemove.push(item.vaultKey);
      }
    }
    return keysToRemove;
  }

  /**
   * 打开书籍或首次读取记忆时一次性预热该书全部历史记忆（单次 DO RPC）：
   * - 保留本地已有 Bekko 语义向量与未同步本地编辑/删除
   * - 核对并清理曾已同步但已在远端删除的记忆
   * - 持久化该书 `memoriesHydrated = true`，避免重复拉取
   */
  async fetchBookMemories(bookId: string): Promise<number> {
    this.assertSessionActive();
    const records = await this.api.getBookMemories(bookId);
    const { existingList, existingMap } = await this.loadMetaSnapshot();
    const metaUpdates: CloudVaultItemSyncState[] = [];
    const remoteMemoryKeys = new Set<string>();
    let count = 0;

    for (const rec of records) {
      if (!rec.deleted) remoteMemoryKeys.add(rec.key);
      if (await this.applyRecordIfActive(rec, existingMap.get(rec.key), metaUpdates)) {
        count += 1;
      }
    }

    const keysToRemove = await this.reconcileRemoteMemoryDeletions(
      bookId,
      existingList,
      remoteMemoryKeys,
    );

    const bookMeta = existingMap.get(cloudBookKey(bookId));
    if (bookMeta && !bookMeta.deletedLocally) {
      metaUpdates.push({ ...bookMeta, memoriesHydrated: true });
    }

    await this.putMetaItemsChecked(metaUpdates);
    await this.deleteMetaItemsChecked(keysToRemove);
    await CloudVaultMetaService.markIncompleteBookMemoriesHydrated(bookId, this.userId);
    return count;
  }

  private async collectLocalSnapshot(): Promise<{
    entries: PendingSnapshotEntry[];
    bookIds: Set<string>;
    bookChapterKeys: Set<string>;
  }> {
    const entries: PendingSnapshotEntry[] = [];
    const bookIds = new Set<string>();
    const bookChapterKeys = new Set<string>();

    const policy = this.getEffectivePolicy();
    const cleanSettings = buildSettingsWirePayload(this.adapter.getSettings(), policy);
    entries.push({
      vaultKey: cloudSingletonKey('settings'),
      kind: 'singleton',
      bookId: null,
      itemId: 'settings',
      payload: cleanSettings,
      localHash: await sha256HexString(canonicalStringify(cleanSettings)),
    });

    const sortedModels = buildAIModelsWirePayload(this.adapter.getAIModels(), policy);
    entries.push({
      vaultKey: cloudSingletonKey('ai_models'),
      kind: 'singleton',
      bookId: null,
      itemId: 'ai_models',
      payload: sortedModels,
      localHash: await sha256HexString(canonicalStringify(sortedModels)),
      listItemIds: extractListItemIds(sortedModels),
    });

    const sortedCovers = sortCoversById(this.adapter.getCoverHistory());
    entries.push({
      vaultKey: cloudSingletonKey('cover_history'),
      kind: 'singleton',
      bookId: null,
      itemId: 'cover_history',
      payload: sortedCovers,
      localHash: await sha256HexString(canonicalStringify(sortedCovers)),
      listItemIds: extractListItemIds(sortedCovers),
    });

    for (const book of this.adapter.getBooks()) {
      bookIds.add(book.id);
      const bookMeta = stripChapterBodiesFromBook(book);
      entries.push({
        vaultKey: cloudBookKey(book.id),
        kind: 'book',
        bookId: book.id,
        itemId: book.id,
        payload: bookMeta,
        localHash: await sha256HexString(canonicalStringify(bookMeta)),
        bookVolumeIds: extractBookVolumeIds(bookMeta),
        bookChapterIds: extractBookChapterIds(bookMeta),
      });

      for (const vol of book.volumes ?? []) {
        for (const ch of vol.chapters ?? []) {
          const chKey = cloudChapterKey(book.id, ch.id);
          bookChapterKeys.add(chKey);
          const paragraphs = await this.adapter.loadChapterContent(book.id, ch.id);
          if (paragraphs !== undefined) {
            const chapterPayload: CloudChapterPayload = {
              bookId: book.id,
              chapterId: ch.id,
              paragraphs,
            };
            entries.push({
              vaultKey: chKey,
              kind: 'chapter',
              bookId: book.id,
              itemId: ch.id,
              payload: chapterPayload,
              localHash: await sha256HexString(canonicalStringify(chapterPayload)),
              chapterSourceHash: await computeChapterSourceHash(paragraphs),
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

    return { entries, bookIds, bookChapterKeys };
  }

  private async readLiveLocalForDeletedRemote(
    entry: PendingSnapshotEntry,
  ): Promise<ResolvedConflictPayload> {
    if (entry.kind === 'singleton') {
      const policy =
        entry.itemId === 'ai_models'
          ? await this.refreshRemoteSyncPolicy()
          : this.getEffectivePolicy();
      if (entry.itemId === 'ai_models') {
        return {
          payload: buildAIModelsWirePayload(this.adapter.getAIModels(), policy),
          remoteListItemIds: [],
        };
      }
      if (entry.itemId === 'cover_history') {
        return { payload: sortCoversById(this.adapter.getCoverHistory()), remoteListItemIds: [] };
      }
      if (entry.itemId === 'settings') {
        return { payload: buildSettingsWirePayload(this.adapter.getSettings(), policy) };
      }
      return { payload: entry.payload };
    }
    if (entry.kind === 'book') {
      const liveBook = this.adapter.getBooks().find((b) => b.id === entry.itemId);
      if (!liveBook) return { deletedLocally: true };
      return {
        payload: stripChapterBodiesFromBook(liveBook),
        remoteBookVolumeIds: [],
        remoteBookChapterIds: [],
      };
    }
    if (entry.kind === 'chapter') {
      const liveParagraphs = entry.bookId
        ? await this.adapter.loadChapterContent(entry.bookId, entry.itemId)
        : undefined;
      if (liveParagraphs === undefined) return { deletedLocally: true };
      return {
        payload: {
          bookId: entry.bookId ?? (entry.payload as CloudChapterPayload).bookId,
          chapterId: entry.itemId,
          paragraphs: liveParagraphs,
        },
      };
    }
    if (entry.kind === 'memory') {
      const liveMem = await this.readLiveLocalMemory(entry.bookId, entry.itemId);
      if (!liveMem) return { deletedLocally: true };
      return { payload: liveMem };
    }
    return { payload: entry.payload };
  }

  private async readLiveLocalMemory(
    bookId: string | null,
    memoryId: string,
  ): Promise<Memory | undefined> {
    if (!bookId) return undefined;
    const rawMemories = await this.adapter.getBookMemories(bookId);
    const normalized = normalizeMemoriesForSync({ [bookId]: rawMemories })[bookId] ?? [];
    return normalized.find((m) => m.id === memoryId);
  }

  private async refreshRemoteSyncPolicy(): Promise<CloudSyncPolicy> {
    const settingsRes = await this.api.getItem(cloudSingletonKey('settings'));
    this.assertSessionActive();
    if (settingsRes.status === 'ok' && settingsRes.item.ciphertextBase64) {
      const remoteDecrypted = await this.decryptRecordPayload<CloudSettingsWirePayload>(
        settingsRes.item,
      );
      const { policy: remotePolicy } = extractCloudSyncPolicy(remoteDecrypted);
      const policyOutcome = mergeCloudSyncPolicy(this.getEffectivePolicy(), remotePolicy);
      if (policyOutcome.adoptedRemote) {
        await this.updateEffectivePolicy(policyOutcome.effective);
      }
      return policyOutcome.effective;
    }
    return this.getEffectivePolicy();
  }

  private async resolveSingletonConflictPayload(
    entry: PendingSnapshotEntry,
    remoteRecord: CloudVaultItemRecord,
    existing: CloudVaultItemSyncState | undefined,
  ): Promise<ResolvedConflictPayload> {
    if (entry.itemId === 'ai_models') {
      const policy = await this.refreshRemoteSyncPolicy();
      const remoteModels = sortAIModelsById(
        await this.decryptRecordPayload<AIModel[]>(remoteRecord),
      );
      this.assertSessionActive();
      const liveModels = sortAIModelsById(this.adapter.getAIModels());
      const remoteComparable = policy.syncApiKeys
        ? remoteModels
        : stripAIModelsApiKeys(remoteModels);
      const merged = mergeAIModelsForCloud(liveModels, remoteComparable, {
        ...resolveListBaselineIds(existing),
        preserveLocalApiKeys: !policy.syncApiKeys,
      });
      if (canonicalStringify(merged) !== canonicalStringify(liveModels)) {
        await this.adapter.applyAIModels(merged);
      }
      const mergedWire = buildAIModelsWirePayload(merged, policy);
      // 须与远端原始模型（未剥离密钥）比对，确保关闭同步后远端残留密钥仍会被覆盖净化
      const matchesRemote = canonicalStringify(mergedWire) === canonicalStringify(remoteModels);
      return {
        payload: mergedWire,
        ...(matchesRemote ? { matchesRemote: true } : {}),
        remoteListItemIds: extractListItemIds(remoteComparable),
      };
    }
    if (entry.itemId === 'cover_history') {
      const remoteRaw = await this.decryptRecordPayload<CoverHistoryItem[]>(remoteRecord);
      this.assertSessionActive();
      const remoteCovers = sortCoversById(
        remoteRaw.map((c) => ({
          ...c,
          addedAt: c.addedAt instanceof Date ? c.addedAt : new Date(c.addedAt),
        })),
      );
      const liveCovers = sortCoversById(this.adapter.getCoverHistory());
      const merged = mergeCoverHistoryForCloud(
        liveCovers,
        remoteCovers,
        resolveListBaselineIds(existing),
      );
      const mergedCanonical = canonicalStringify(merged);
      if (mergedCanonical !== canonicalStringify(liveCovers)) {
        await this.adapter.applyCoverHistory(merged);
      }
      const matchesRemote = mergedCanonical === canonicalStringify(remoteCovers);
      return {
        payload: merged,
        ...(matchesRemote ? { matchesRemote: true } : {}),
        remoteListItemIds: extractListItemIds(remoteCovers),
      };
    }
    if (entry.itemId === 'settings') {
      const remoteDecrypted =
        await this.decryptRecordPayload<CloudSettingsWirePayload>(remoteRecord);
      const { policy: remotePolicy, settings: remoteSettings } =
        extractCloudSyncPolicy(remoteDecrypted);
      const policyOutcome = mergeCloudSyncPolicy(this.getEffectivePolicy(), remotePolicy);
      if (policyOutcome.adoptedRemote) {
        await this.updateEffectivePolicy(policyOutcome.effective);
      }
      const effectivePolicy = policyOutcome.effective;
      this.assertSessionActive();
      const liveSettings = stripAppSettingsLocalFields(this.adapter.getSettings());
      const merged = mergeSettingsForCloud(liveSettings, remoteSettings, {
        preserveLocalApiKeys: !effectivePolicy.syncApiKeys,
      });
      if (
        canonicalStringify(stripAppSettingsLocalFields(merged)) !== canonicalStringify(liveSettings)
      ) {
        await this.adapter.applySettings(merged);
      }
      const mergedWire = buildSettingsWirePayload(merged, effectivePolicy);
      const remoteNorm = stripAppSettingsLocalFields(remoteSettings);
      const remoteActualWire: CloudSettingsWirePayload = remotePolicy
        ? { ...remoteNorm, __cloudSyncPolicy: remotePolicy }
        : remoteNorm;
      const matchesRemote =
        !policyOutcome.localAhead &&
        canonicalStringify(mergedWire) === canonicalStringify(remoteActualWire);
      return {
        payload: mergedWire,
        ...(matchesRemote ? { matchesRemote: true } : {}),
      };
    }
    return { payload: entry.payload };
  }

  private async resolveEntityConflictPayload(
    entry: PendingSnapshotEntry,
    remoteRecord: CloudVaultItemRecord,
    existing: CloudVaultItemSyncState | undefined,
  ): Promise<ResolvedConflictPayload> {
    if (entry.kind === 'chapter') {
      const remoteChapter = await this.decryptRecordPayload<CloudChapterPayload>(remoteRecord);
      this.assertSessionActive();
      const liveParagraphs = entry.bookId
        ? await this.adapter.loadChapterContent(entry.bookId, entry.itemId)
        : undefined;
      if (liveParagraphs === undefined) return { deletedLocally: true };
      const bookId = entry.bookId ?? (entry.payload as CloudChapterPayload).bookId;
      const livePayload: CloudChapterPayload = {
        bookId,
        chapterId: entry.itemId,
        paragraphs: liveParagraphs,
      };
      const remoteCanonical = canonicalStringify(remoteChapter);
      const liveCanonical = canonicalStringify(livePayload);
      const remoteSourceHash = await computeChapterSourceHash(remoteChapter.paragraphs);
      if (liveCanonical === remoteCanonical) {
        return {
          payload: remoteChapter,
          matchesRemote: true,
          remoteChapterSourceHash: remoteSourceHash,
        };
      }
      const localSourceHash = await computeChapterSourceHash(liveParagraphs);
      const pref = decideChapterStructurePreference(localSourceHash, remoteSourceHash, existing);
      const mergedParagraphs = mergeChapterParagraphs(
        liveParagraphs,
        remoteChapter.paragraphs,
        pref,
      );
      const mergedPayload: CloudChapterPayload = {
        bookId,
        chapterId: entry.itemId,
        paragraphs: mergedParagraphs,
      };
      const mergedCanonical = canonicalStringify(mergedPayload);
      if (entry.bookId && mergedCanonical !== liveCanonical) {
        await this.adapter.saveChapterContent(entry.bookId, entry.itemId, mergedParagraphs);
      }
      const matchesRemote = mergedCanonical === remoteCanonical;
      return {
        payload: mergedPayload,
        ...(matchesRemote ? { matchesRemote: true } : {}),
        remoteChapterSourceHash: remoteSourceHash,
      };
    }
    if (entry.kind === 'book') {
      const remoteBook = reviveNovelDates(await this.decryptRecordPayload<Novel>(remoteRecord));
      this.assertSessionActive();
      const liveBookRaw = this.adapter.getBooks().find((b) => b.id === entry.itemId);
      if (!liveBookRaw) return { deletedLocally: true };
      const liveMeta = stripChapterBodiesFromBook(liveBookRaw);
      const remoteMeta = stripChapterBodiesFromBook(remoteBook);
      const merged = mergeNovelMetadataForCloud(
        liveMeta,
        remoteBook,
        resolveBookDirectoryBaselines(existing),
      );
      const mergedMeta = stripChapterBodiesFromBook(merged);
      const mergedCanonical = canonicalStringify(mergedMeta);
      if (mergedCanonical !== canonicalStringify(liveMeta)) {
        await this.adapter.upsertBook(merged);
      }
      const matchesRemote = mergedCanonical === canonicalStringify(remoteMeta);
      return {
        payload: mergedMeta,
        ...(matchesRemote ? { matchesRemote: true } : {}),
        remoteBookVolumeIds: extractBookVolumeIds(remoteBook),
        remoteBookChapterIds: extractBookChapterIds(remoteBook),
      };
    }
    if (entry.kind === 'memory') {
      const remoteRaw = await this.decryptRecordPayload<Memory>(remoteRecord);
      const remoteNorm =
        normalizeMemoriesForSync({ [remoteRaw.bookId]: [remoteRaw] })[remoteRaw.bookId]?.[0] ??
        remoteRaw;
      this.assertSessionActive();
      const liveMem = await this.readLiveLocalMemory(entry.bookId, entry.itemId);
      if (!liveMem) return { deletedLocally: true };
      const merged = mergeMemoryForCloud(liveMem, remoteNorm);
      const mergedCanonical = canonicalStringify(merged);
      if (mergedCanonical !== canonicalStringify(liveMem)) {
        await this.adapter.upsertMemory(merged);
      }
      const matchesRemote = mergedCanonical === canonicalStringify(remoteNorm);
      return {
        payload: merged,
        ...(matchesRemote ? { matchesRemote: true } : {}),
      };
    }
    return { payload: entry.payload };
  }

  private async isBookRecreated(
    bookId: string | null,
    existing: CloudVaultItemSyncState | undefined,
    recreatedBookIds: ReadonlySet<string>,
  ): Promise<boolean> {
    if (existing?.recreatedLocally) return true;
    if (!bookId) return false;
    if (recreatedBookIds.has(bookId)) return true;
    const bookMeta = await CloudVaultMetaService.getItem(cloudBookKey(bookId));
    this.assertSessionActive();
    return Boolean(bookMeta?.recreatedLocally);
  }

  private async resolveDeletedRemoteBookConflict(
    entry: PendingSnapshotEntry,
    remoteRecord: CloudVaultItemRecord,
    existing: CloudVaultItemSyncState | undefined,
    recreatedBookIds: Set<string>,
    liveMetaMap: ReadonlyMap<string, CloudVaultItemSyncState>,
  ): Promise<ResolvedConflictPayload> {
    const bookId = entry.itemId;
    const liveBook = this.adapter.getBooks().find((b) => b.id === bookId);
    if (!liveBook) {
      this.assertSessionActive();
      await CloudVaultMetaService.deleteItemsForBook(bookId);
      return { acceptRemoteDeletion: true, deletedBookId: bookId };
    }
    const isRecreated = await this.isBookRecreated(bookId, existing, recreatedBookIds);
    if (isRecreated || getBookEffectiveLastEditedMs(liveBook) > remoteRecord.updatedAt) {
      recreatedBookIds.add(bookId);
      return this.readLiveLocalForDeletedRemote(entry);
    }
    await this.deleteLocalBookCascade(bookId, [...liveMetaMap.values()], liveBook);
    this.assertSessionActive();
    await CloudVaultMetaService.deleteItemsForBook(bookId);
    return { acceptRemoteDeletion: true, deletedBookId: bookId };
  }

  private async resolveDeletedRemoteMemoryConflict(
    entry: PendingSnapshotEntry,
    remoteRecord: CloudVaultItemRecord,
    existing: CloudVaultItemSyncState | undefined,
    recreatedBookIds: Set<string>,
  ): Promise<ResolvedConflictPayload> {
    const liveMem = await this.readLiveLocalMemory(entry.bookId, entry.itemId);
    this.assertSessionActive();
    if (!liveMem) {
      await this.deleteMetaItemsChecked([entry.vaultKey]);
      return { acceptRemoteDeletion: true };
    }
    const hasLiveBook =
      entry.bookId !== null && this.adapter.getBooks().some((b) => b.id === entry.bookId);
    const bookRecreated = await this.isBookRecreated(entry.bookId, existing, recreatedBookIds);
    if (hasLiveBook && (bookRecreated || memoryModifiedAt(liveMem) > remoteRecord.updatedAt)) {
      return { payload: liveMem };
    }
    if (entry.bookId) {
      this.assertSessionActive();
      await this.adapter.deleteMemory(entry.bookId, entry.itemId);
    }
    await this.deleteMetaItemsChecked([entry.vaultKey]);
    return { acceptRemoteDeletion: true };
  }

  private async resolveDeletedRemoteChapterConflict(
    entry: PendingSnapshotEntry,
    remoteRecord: CloudVaultItemRecord,
    existing: CloudVaultItemSyncState | undefined,
    recreatedBookIds: Set<string>,
  ): Promise<ResolvedConflictPayload> {
    const liveParagraphs = entry.bookId
      ? await this.adapter.loadChapterContent(entry.bookId, entry.itemId)
      : undefined;
    this.assertSessionActive();
    if (liveParagraphs === undefined) {
      await this.deleteMetaItemsChecked([entry.vaultKey]);
      return { acceptRemoteDeletion: true };
    }
    const liveBook = entry.bookId
      ? this.adapter.getBooks().find((b) => b.id === entry.bookId)
      : undefined;
    const liveChapter = liveBook ? findChapterInBook(liveBook, entry.itemId) : undefined;
    const bookRecreated = await this.isBookRecreated(entry.bookId, existing, recreatedBookIds);
    if (
      liveBook &&
      liveChapter &&
      (bookRecreated || toEpochMs(liveChapter.lastEdited) > remoteRecord.updatedAt)
    ) {
      return this.readLiveLocalForDeletedRemote(entry);
    }
    if (entry.bookId) {
      this.assertSessionActive();
      await this.adapter.deleteChapterContent(entry.bookId, entry.itemId);
    }
    await this.deleteMetaItemsChecked([entry.vaultKey]);
    return { acceptRemoteDeletion: true };
  }

  private async resolveDeletedRemoteConflict(
    entry: PendingSnapshotEntry,
    remoteRecord: CloudVaultItemRecord,
    existing: CloudVaultItemSyncState | undefined,
    recreatedBookIds: Set<string>,
    liveMetaMap: ReadonlyMap<string, CloudVaultItemSyncState>,
  ): Promise<ResolvedConflictPayload> {
    if (entry.kind === 'book') {
      return this.resolveDeletedRemoteBookConflict(
        entry,
        remoteRecord,
        existing,
        recreatedBookIds,
        liveMetaMap,
      );
    }
    if (entry.kind === 'memory') {
      return this.resolveDeletedRemoteMemoryConflict(
        entry,
        remoteRecord,
        existing,
        recreatedBookIds,
      );
    }
    if (entry.kind === 'chapter') {
      return this.resolveDeletedRemoteChapterConflict(
        entry,
        remoteRecord,
        existing,
        recreatedBookIds,
      );
    }
    return this.readLiveLocalForDeletedRemote(entry);
  }

  private async resolveConflictPayload(
    entry: PendingSnapshotEntry,
    remoteRecord: CloudVaultItemRecord,
    existing: CloudVaultItemSyncState | undefined,
    recreatedBookIds: Set<string>,
    liveMetaMap: ReadonlyMap<string, CloudVaultItemSyncState>,
  ): Promise<ResolvedConflictPayload> {
    if (remoteRecord.deleted) {
      return this.resolveDeletedRemoteConflict(
        entry,
        remoteRecord,
        existing,
        recreatedBookIds,
        liveMetaMap,
      );
    }
    if (!remoteRecord.ciphertextBase64) {
      return this.readLiveLocalForDeletedRemote(entry);
    }
    if (entry.kind === 'singleton') {
      return this.resolveSingletonConflictPayload(entry, remoteRecord, existing);
    }
    return this.resolveEntityConflictPayload(entry, remoteRecord, existing);
  }

  private async flushDeletedBooks(
    currentBookIds: Set<string>,
    existingMap: Map<string, CloudVaultItemSyncState>,
  ): Promise<{ pushedCount: number; storageUsedBytes?: number; deletedBookIds: Set<string> }> {
    let pushedCount = 0;
    let storageUsedBytes: number | undefined;
    const deletedBookIds = new Set<string>();

    for (const item of existingMap.values()) {
      if (item.kind !== 'book') continue;
      // 跳过已向云端确认删除的水印记录，避免重复发起级联删书请求
      const shouldDelete =
        item.deletedLocally ||
        (item.version > 0 &&
          item.confirmedDeleteSeq === undefined &&
          !currentBookIds.has(item.itemId));
      if (!shouldDelete) continue;

      const res = await this.deleteBookRemote(item.itemId);
      storageUsedBytes = res.storageUsedBytes;
      pushedCount += 1;
      for (const [k, v] of existingMap.entries()) {
        if (v.bookId === item.itemId) existingMap.delete(k);
      }
      // 若删云期间未发生本地撤销恢复，把该书加入已删排除集合，避免同轮旧快照把该书当作新书重推
      const latestMeta = await CloudVaultMetaService.getItem(cloudBookKey(item.itemId));
      this.assertSessionActive();
      if (!latestMeta?.recreatedLocally) {
        deletedBookIds.add(item.itemId);
      } else {
        existingMap.set(latestMeta.vaultKey, latestMeta);
      }
    }

    return {
      pushedCount,
      deletedBookIds,
      ...(storageUsedBytes !== undefined ? { storageUsedBytes } : {}),
    };
  }

  private copyPreservedMetaFields(
    target: CloudVaultItemSyncState,
    existing: CloudVaultItemSyncState,
  ): void {
    const keys = [
      'remoteVersion',
      'etag',
      'ciphertextSha256',
      'localHash',
      'chapterSourceHash',
      'bookVolumeIds',
      'bookChapterIds',
      'remoteChapterIds',
      'listItemIds',
      'memoriesHydrated',
      'chaptersReconciled',
      'confirmedDeleteSeq',
    ] as const;
    const out = target as unknown as Record<string, unknown>;
    const src = existing as unknown as Record<string, unknown>;
    for (const key of keys) {
      if (src[key] !== undefined) out[key] = src[key];
    }
  }

  private buildDirtyMetaState(
    entry: PendingSnapshotEntry,
    existing: CloudVaultItemSyncState | undefined,
    expectedVersion: number,
    recreatedBookIds: ReadonlySet<string>,
  ): CloudVaultItemSyncState {
    const isRecreated =
      Boolean(existing?.recreatedLocally) ||
      (entry.bookId !== null && recreatedBookIds.has(entry.bookId));
    const base: CloudVaultItemSyncState = {
      key: cloudMetaItemStoreKey(entry.vaultKey),
      vaultKey: entry.vaultKey,
      kind: entry.kind,
      bookId: entry.bookId,
      itemId: entry.itemId,
      version: expectedVersion,
      seq: existing?.seq ?? 0,
      remoteNeedsFetch: existing?.remoteNeedsFetch ?? false,
      dirty: true,
      deletedLocally: false,
      updatedAt: Date.now(),
      ...(isRecreated ? { recreatedLocally: true } : {}),
    };
    if (existing) {
      this.copyPreservedMetaFields(base, existing);
    }
    return base;
  }

  private collectDirtyPuts(
    entries: PendingSnapshotEntry[],
    existingMap: Map<string, CloudVaultItemSyncState>,
    recreatedBookIds: ReadonlySet<string>,
  ): {
    dirtyPuts: Array<{ entry: PendingSnapshotEntry; expectedVersion: number }>;
    dirtyMetaToPersist: CloudVaultItemSyncState[];
    presentKeys: Set<string>;
  } {
    const dirtyPuts: Array<{ entry: PendingSnapshotEntry; expectedVersion: number }> = [];
    const dirtyMetaToPersist: CloudVaultItemSyncState[] = [];
    const presentKeys = new Set<string>();

    for (const entry of entries) {
      presentKeys.add(entry.vaultKey);
      const existing = existingMap.get(entry.vaultKey);
      const changed =
        !existing ||
        existing.localHash !== entry.localHash ||
        existing.dirty ||
        Boolean(existing.recreatedLocally) ||
        (entry.bookId !== null && recreatedBookIds.has(entry.bookId));
      if (!changed) continue;

      const expectedVersion = existing?.version ?? 0;
      dirtyPuts.push({ entry, expectedVersion });
      dirtyMetaToPersist.push(
        this.buildDirtyMetaState(entry, existing, expectedVersion, recreatedBookIds),
      );
    }

    return { dirtyPuts, dirtyMetaToPersist, presentKeys };
  }

  private collectUncachedRemovedChapterDeletes(
    presentKeys: Set<string>,
    existingMap: Map<string, CloudVaultItemSyncState>,
    currentBookIds: Set<string>,
    currentBookChapterKeys: Set<string>,
    queuedDeleteKeys: Set<string>,
    now: number,
  ): CloudVaultItemSyncState[] {
    const extraDeletes: CloudVaultItemSyncState[] = [];
    // 未打开/未缓存过的章节在 bootstrap 后无独立 chapter 记录；对照已同步书籍的 bookChapterIds 基线
    // 生成删除操作，避免删除未缓存章节或整卷后云端残留孤立正文占用配额。
    for (const existing of existingMap.values()) {
      if (existing.kind !== 'book' || existing.version <= 0 || existing.deletedLocally) continue;
      if (!currentBookIds.has(existing.itemId)) continue;
      for (const chId of existing.bookChapterIds ?? []) {
        const chKey = cloudChapterKey(existing.itemId, chId);
        if (
          presentKeys.has(chKey) ||
          currentBookChapterKeys.has(chKey) ||
          queuedDeleteKeys.has(chKey)
        ) {
          continue;
        }
        const tracked = existingMap.get(chKey);
        queuedDeleteKeys.add(chKey);
        extraDeletes.push({
          key: cloudMetaItemStoreKey(chKey),
          vaultKey: chKey,
          kind: 'chapter',
          bookId: existing.itemId,
          itemId: chId,
          version: tracked?.version ?? 0,
          seq: tracked?.seq ?? 0,
          remoteNeedsFetch: false,
          dirty: true,
          deletedLocally: true,
          updatedAt: now,
        });
      }
    }
    return extraDeletes;
  }

  private collectDirtyDeletes(
    presentKeys: Set<string>,
    existingMap: Map<string, CloudVaultItemSyncState>,
    currentBookIds: Set<string>,
    currentBookChapterKeys: Set<string>,
  ): CloudVaultItemSyncState[] {
    const dirtyDeletes: CloudVaultItemSyncState[] = [];
    const queuedDeleteKeys = new Set<string>();
    const now = Date.now();

    for (const existing of existingMap.values()) {
      if (presentKeys.has(existing.vaultKey)) continue;
      if (existing.kind !== 'memory' && existing.kind !== 'chapter') continue;
      if (!existing.bookId || !currentBookIds.has(existing.bookId)) continue;

      const isRemovedMemory =
        existing.kind === 'memory' && (existing.deletedLocally || existing.version > 0);
      const hasKnownRemoteChapter = existing.version > 0 || (existing.remoteVersion ?? 0) > 0;
      const isRemovedChapter =
        existing.kind === 'chapter' &&
        (existing.deletedLocally ||
          (hasKnownRemoteChapter && !currentBookChapterKeys.has(existing.vaultKey)));

      if (!isRemovedMemory && !isRemovedChapter) continue;

      queuedDeleteKeys.add(existing.vaultKey);
      dirtyDeletes.push({
        ...existing,
        dirty: true,
        deletedLocally: true,
        remoteNeedsFetch: false,
        updatedAt: now,
      });
    }

    dirtyDeletes.push(
      ...this.collectUncachedRemovedChapterDeletes(
        presentKeys,
        existingMap,
        currentBookIds,
        currentBookChapterKeys,
        queuedDeleteKeys,
        now,
      ),
    );
    return dirtyDeletes;
  }

  private buildDirtyQueue(
    entries: PendingSnapshotEntry[],
    existingMap: Map<string, CloudVaultItemSyncState>,
    currentBookIds: Set<string>,
    currentBookChapterKeys: Set<string>,
    recreatedBookIds: ReadonlySet<string>,
  ): {
    dirtyPuts: Array<{ entry: PendingSnapshotEntry; expectedVersion: number }>;
    dirtyDeletes: CloudVaultItemSyncState[];
    dirtyMetaToPersist: CloudVaultItemSyncState[];
  } {
    const { dirtyPuts, dirtyMetaToPersist, presentKeys } = this.collectDirtyPuts(
      entries,
      existingMap,
      recreatedBookIds,
    );
    const dirtyDeletes = this.collectDirtyDeletes(
      presentKeys,
      existingMap,
      currentBookIds,
      currentBookChapterKeys,
    );
    return {
      dirtyPuts,
      dirtyDeletes,
      dirtyMetaToPersist: [...dirtyMetaToPersist, ...dirtyDeletes],
    };
  }

  private async encryptAndChunkDirtyItems(
    dirtyPuts: Array<{
      entry: PendingSnapshotEntry;
      expectedVersion: number;
      policyGuardOnly?: boolean;
    }>,
    dirtyDeletes: CloudVaultItemSyncState[],
  ): Promise<QueuedBatchItem[][]> {
    const queue: QueuedBatchItem[] = [];

    for (const item of dirtyPuts) {
      const ciphertextBase64 = await encryptVaultItem(
        this.vaultKey,
        this.userId,
        item.entry.vaultKey,
        CURRENT_CIPHER_VERSION,
        item.entry.payload,
      );
      queue.push({
        vaultKey: item.entry.vaultKey,
        kind: item.entry.kind,
        bookId: item.entry.bookId,
        itemId: item.entry.itemId,
        entry: item.entry,
        ...(item.policyGuardOnly ? { policyGuardOnly: true } : {}),
        op: {
          op: 'put',
          key: item.entry.vaultKey,
          ciphertextBase64,
          cipherVersion: CURRENT_CIPHER_VERSION,
          expectedVersion: item.expectedVersion,
        },
      });
    }

    for (const del of dirtyDeletes) {
      queue.push({
        vaultKey: del.vaultKey,
        kind: del.kind,
        bookId: del.bookId,
        itemId: del.itemId,
        op: {
          op: 'delete',
          key: del.vaultKey,
          ...(del.version > 0 ? { expectedVersion: del.version } : {}),
        },
      });
    }

    const batches: QueuedBatchItem[][] = [];
    let offset = 0;
    while (offset < queue.length) {
      const batchItems: QueuedBatchItem[] = [];
      let approxBytes = 0;
      while (offset < queue.length && batchItems.length < MAX_BATCH_OPS) {
        const next = queue[offset]!;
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

  private async buildNextEntryAfterConflict(
    entry: PendingSnapshotEntry,
    mergedPayload: unknown,
  ): Promise<PendingSnapshotEntry> {
    const mergedHash = await sha256HexString(canonicalStringify(mergedPayload));
    const nextChapterSourceHash =
      entry.kind === 'chapter'
        ? await computeChapterSourceHash((mergedPayload as CloudChapterPayload).paragraphs)
        : entry.chapterSourceHash;
    const nextBookVolumeIds =
      entry.kind === 'book' ? extractBookVolumeIds(mergedPayload as Novel) : entry.bookVolumeIds;
    const nextBookChapterIds =
      entry.kind === 'book' ? extractBookChapterIds(mergedPayload as Novel) : entry.bookChapterIds;
    const isListSingleton =
      entry.kind === 'singleton' &&
      (entry.itemId === 'ai_models' || entry.itemId === 'cover_history');
    const nextListItemIds = isListSingleton
      ? extractListItemIds(mergedPayload as ReadonlyArray<{ id: string }>)
      : entry.listItemIds;
    return {
      ...entry,
      payload: mergedPayload,
      localHash: mergedHash,
      ...(nextChapterSourceHash !== undefined ? { chapterSourceHash: nextChapterSourceHash } : {}),
      ...(nextBookVolumeIds !== undefined ? { bookVolumeIds: nextBookVolumeIds } : {}),
      ...(nextBookChapterIds !== undefined ? { bookChapterIds: nextBookChapterIds } : {}),
      ...(nextListItemIds !== undefined ? { listItemIds: nextListItemIds } : {}),
    };
  }

  private async persistConflictRemoteState(
    remoteCurrent: CloudVaultItemRecord | null,
    resolved: Exclude<
      ResolvedConflictPayload,
      { deletedLocally: true } | { acceptRemoteDeletion: true }
    >,
    existing: CloudVaultItemSyncState | undefined,
    recreatedLocally?: boolean,
  ): Promise<CloudVaultItemSyncState | undefined> {
    if (!remoteCurrent) return undefined;
    const persistedState = toSyncState(remoteCurrent, {
      chapterSourceHash: resolved.remoteChapterSourceHash ?? existing?.chapterSourceHash,
      bookVolumeIds: resolved.remoteBookVolumeIds ?? existing?.bookVolumeIds,
      bookChapterIds: resolved.remoteBookChapterIds ?? existing?.bookChapterIds,
      remoteChapterIds: existing?.remoteChapterIds,
      listItemIds: resolved.remoteListItemIds ?? existing?.listItemIds,
      memoriesHydrated: existing?.memoriesHydrated,
      chaptersReconciled: existing?.chaptersReconciled,
      confirmedDeleteSeq: existing?.confirmedDeleteSeq,
      recreatedLocally: recreatedLocally || existing?.recreatedLocally ? true : undefined,
      dirty: true,
      deletedLocally: false,
    });
    await this.putMetaItemsChecked([persistedState]);
    return persistedState;
  }

  private async convertConflictTargetToDelete(
    target: QueuedBatchItem,
    remoteCurrent: CloudVaultItemRecord | null,
    remoteVersion: number,
  ): Promise<CloudVaultItemSyncState | undefined> {
    delete target.entry;
    target.op = {
      op: 'delete',
      key: target.vaultKey,
      ...(remoteVersion > 0 ? { expectedVersion: remoteVersion } : {}),
    };
    if (!remoteCurrent) return undefined;
    const persistedDelete = toSyncState(remoteCurrent, { dirty: true, deletedLocally: true });
    await this.putMetaItemsChecked([persistedDelete]);
    return persistedDelete;
  }

  private async resolveDeleteConflictTarget(
    target: QueuedBatchItem,
    remoteCurrent: CloudVaultItemRecord | null,
    remoteVersion: number,
  ): Promise<BatchConflictResolution> {
    // 远端条目已不存在或已被标记删除墓碑，直接清理本地删除元数据并丢弃操作，避免无意义重试
    if (!remoteCurrent || remoteCurrent.deleted) {
      await this.deleteMetaItemsChecked([target.vaultKey]);
      return { action: 'drop' };
    }
    const updatedMeta = await this.convertConflictTargetToDelete(
      target,
      remoteCurrent,
      remoteVersion,
    );
    return updatedMeta ? { action: 'retry', updatedMeta } : { action: 'retry' };
  }

  private async dropMatchedConflictTarget(
    remoteCurrent: CloudVaultItemRecord,
    resolved: Exclude<
      ResolvedConflictPayload,
      { deletedLocally: true } | { acceptRemoteDeletion: true }
    >,
    existing: CloudVaultItemSyncState | undefined,
  ): Promise<BatchConflictResolution> {
    // 严格以已确认与远端等价的 resolved.payload 计算干净基线，避免回读本地状态时把合并期间的并发新编辑误标为干净
    const cleanLocalHash = await sha256HexString(canonicalStringify(resolved.payload));
    const cleanMeta = toSyncState(remoteCurrent, {
      localHash: cleanLocalHash,
      chapterSourceHash: resolved.remoteChapterSourceHash ?? existing?.chapterSourceHash,
      bookVolumeIds: resolved.remoteBookVolumeIds ?? existing?.bookVolumeIds,
      bookChapterIds: resolved.remoteBookChapterIds ?? existing?.bookChapterIds,
      remoteChapterIds: existing?.remoteChapterIds,
      listItemIds: resolved.remoteListItemIds ?? existing?.listItemIds,
      memoriesHydrated: existing?.memoriesHydrated,
      chaptersReconciled: existing?.chaptersReconciled,
      dirty: false,
      deletedLocally: false,
    });
    await this.putMetaItemsChecked([cleanMeta]);
    return { action: 'drop', updatedMeta: cleanMeta };
  }

  private shouldKeepSettingsPolicyGuard(
    target: QueuedBatchItem,
    activeItems: readonly QueuedBatchItem[],
  ): boolean {
    if (!this.getEffectivePolicy().syncApiKeys) return false;
    if (target.vaultKey !== cloudSingletonKey('settings')) return false;
    const modelsKey = cloudSingletonKey('ai_models');
    return activeItems.some(
      (item) =>
        item.vaultKey === modelsKey &&
        item.op.op === 'put' &&
        Array.isArray(item.entry?.payload) &&
        (item.entry.payload as AIModel[]).some((m) => Boolean(m.apiKey?.trim())),
    );
  }

  private async resolveSingleBatchConflict(
    target: QueuedBatchItem,
    remoteCurrent: CloudVaultItemRecord | null,
    existing: CloudVaultItemSyncState | undefined,
    recreatedBookIds: Set<string>,
    liveMetaMap: ReadonlyMap<string, CloudVaultItemSyncState>,
    activeItems: readonly QueuedBatchItem[],
  ): Promise<BatchConflictResolution> {
    this.assertSessionActive();
    const remoteVersion = remoteCurrent?.version ?? 0;

    if (target.op.op === 'delete' || !target.entry) {
      return this.resolveDeleteConflictTarget(target, remoteCurrent, remoteVersion);
    }

    const resolved: ResolvedConflictPayload = remoteCurrent
      ? await this.resolveConflictPayload(
          target.entry,
          remoteCurrent,
          existing,
          recreatedBookIds,
          liveMetaMap,
        )
      : await this.readLiveLocalForDeletedRemote(target.entry);
    this.assertSessionActive();
    if (resolved.acceptRemoteDeletion) {
      return resolved.deletedBookId !== undefined
        ? { action: 'drop', deletedBookId: resolved.deletedBookId }
        : { action: 'drop' };
    }
    if (resolved.deletedLocally) {
      return this.resolveDeleteConflictTarget(target, remoteCurrent, remoteVersion);
    }

    // 合并后载荷与远端完全等价时（除同批仍有含密钥 ai_models 待上传、需保留 settings 版本守卫外），直接落盘干净元数据并跳过冗余上传
    const keepPolicyGuard = this.shouldKeepSettingsPolicyGuard(target, activeItems);
    if (resolved.matchesRemote && remoteCurrent && !keepPolicyGuard) {
      return this.dropMatchedConflictTarget(remoteCurrent, resolved, existing);
    }

    const nextEntry = await this.buildNextEntryAfterConflict(target.entry, resolved.payload);
    const mergedCipher = await encryptVaultItem(
      this.vaultKey,
      this.userId,
      target.vaultKey,
      CURRENT_CIPHER_VERSION,
      resolved.payload,
    );
    this.assertSessionActive();
    target.entry = nextEntry;
    target.op = {
      op: 'put',
      key: target.vaultKey,
      ciphertextBase64: mergedCipher,
      cipherVersion: CURRENT_CIPHER_VERSION,
      expectedVersion: remoteVersion,
    };
    const isRecreated = target.bookId !== null && recreatedBookIds.has(target.bookId);
    // 立即持久化已解决的远端基准版本号与基线摘要，避免同批次后续冲突或中断丢失前序进度
    const updatedMeta = await this.persistConflictRemoteState(
      remoteCurrent,
      resolved,
      existing,
      isRecreated,
    );
    return updatedMeta ? { action: 'retry', updatedMeta } : { action: 'retry' };
  }

  private recordChapterBookDelta(
    chapterDeltaByBook: Map<string, { added: Set<string>; removed: Set<string> }>,
    bookId: string,
    chapterId: string,
    removed: boolean,
  ): void {
    const entry = chapterDeltaByBook.get(bookId) ?? {
      added: new Set<string>(),
      removed: new Set<string>(),
    };
    if (removed) {
      entry.added.delete(chapterId);
      entry.removed.add(chapterId);
    } else {
      entry.removed.delete(chapterId);
      entry.added.add(chapterId);
    }
    chapterDeltaByBook.set(bookId, entry);
  }

  private buildAppliedPutSyncState(
    meta: CloudVaultItemMeta,
    queued: QueuedBatchItem | undefined,
    existingMap: ReadonlyMap<string, CloudVaultItemSyncState>,
  ): CloudVaultItemSyncState {
    const prev = existingMap.get(meta.key);
    const isFreshLocalBook = prev === undefined || prev.version === 0 || prev.recreatedLocally;
    const bookFields =
      meta.kind === 'book'
        ? {
            memoriesHydrated: prev?.memoriesHydrated ?? (isFreshLocalBook ? true : undefined),
            chaptersReconciled: prev?.chaptersReconciled ?? (isFreshLocalBook ? true : undefined),
            remoteChapterIds: prev?.remoteChapterIds ?? (isFreshLocalBook ? [] : undefined),
          }
        : {};
    return toSyncState(meta, {
      localHash: queued?.entry?.localHash,
      chapterSourceHash: queued?.entry?.chapterSourceHash,
      bookVolumeIds: queued?.entry?.bookVolumeIds,
      bookChapterIds: queued?.entry?.bookChapterIds,
      listItemIds: queued?.entry?.listItemIds,
      ...bookFields,
      dirty: false,
      deletedLocally: false,
    });
  }

  private async commitAppliedBatch(
    batchItems: QueuedBatchItem[],
    applied: CloudVaultItemMeta[],
    existingMap: ReadonlyMap<string, CloudVaultItemSyncState>,
  ): Promise<void> {
    this.assertSessionActive();
    const itemByKey = new Map(batchItems.map((b) => [b.vaultKey, b]));
    const putStates: CloudVaultItemSyncState[] = [];
    const deletedKeys = new Set<string>();
    const chapterDeltaByBook = new Map<string, { added: Set<string>; removed: Set<string> }>();

    // 若待删条目（例如从未上传过正文的空章）在云端本就不存在，服务端 applied 会略过它；
    // 批次整体提交成功后仍须清理对应的本地 deletedLocally 元数据，避免后续同步反复重发删除。
    for (const queued of batchItems) {
      if (queued.op.op !== 'delete') continue;
      deletedKeys.add(queued.vaultKey);
      if (queued.kind === 'chapter' && queued.bookId) {
        this.recordChapterBookDelta(chapterDeltaByBook, queued.bookId, queued.itemId, true);
      }
    }

    for (const meta of applied) {
      const queued = itemByKey.get(meta.key);
      if (meta.deleted || queued?.op.op === 'delete') {
        deletedKeys.add(meta.key);
        if (meta.kind === 'chapter' && meta.bookId) {
          this.recordChapterBookDelta(chapterDeltaByBook, meta.bookId, meta.itemId, true);
        }
        continue;
      }
      putStates.push(this.buildAppliedPutSyncState(meta, queued, existingMap));
      if (meta.kind === 'chapter' && meta.bookId) {
        this.recordChapterBookDelta(chapterDeltaByBook, meta.bookId, meta.itemId, false);
      }
      this.knownAbsentChapterKeys.delete(meta.key);
    }

    await this.applyRemoteChapterIdsDelta(putStates, chapterDeltaByBook);
    await this.putMetaItemsChecked(putStates);
    await this.deleteMetaItemsChecked([...deletedKeys]);
  }

  private async collectActiveDeletedBookIds(bookIds: Iterable<string>): Promise<Set<string>> {
    const deleted = new Set<string>();
    const checked = new Set<string>();
    for (const bookId of bookIds) {
      if (checked.has(bookId)) continue;
      checked.add(bookId);
      const meta = await CloudVaultMetaService.getItem(cloudBookKey(bookId));
      this.assertSessionActive();
      if (
        meta &&
        (meta.deletedLocally || (meta.confirmedDeleteSeq !== undefined && !meta.recreatedLocally))
      ) {
        deleted.add(bookId);
      }
    }
    return deleted;
  }

  private async filterBatchAgainstDeletedBooks(
    batchItems: QueuedBatchItem[],
  ): Promise<QueuedBatchItem[]> {
    const putBookIds = batchItems
      .filter((b) => b.op.op === 'put' && b.bookId !== null)
      .map((b) => b.bookId!);
    if (putBookIds.length === 0) return batchItems;
    const deleted = await this.collectActiveDeletedBookIds(putBookIds);
    if (deleted.size === 0) return batchItems;
    return batchItems.filter(
      (b) => b.op.op !== 'put' || b.bookId === null || !deleted.has(b.bookId),
    );
  }

  private async resanitizePendingItemsForOptOut(items: QueuedBatchItem[]): Promise<void> {
    const policy = this.getEffectivePolicy();
    if (policy.syncApiKeys) return;
    for (const item of items) {
      if (item.op.op !== 'put' || !item.entry || item.kind !== 'singleton') continue;
      if (item.itemId !== 'ai_models' && item.itemId !== 'settings') continue;
      const sanitizedPayload =
        item.itemId === 'ai_models'
          ? buildAIModelsWirePayload(item.entry.payload as AIModel[], policy)
          : buildSettingsWirePayload(
              extractCloudSyncPolicy(item.entry.payload as CloudSettingsWirePayload).settings,
              policy,
            );
      const nextHash = await sha256HexString(canonicalStringify(sanitizedPayload));
      const nextCipher = await encryptVaultItem(
        this.vaultKey,
        this.userId,
        item.vaultKey,
        CURRENT_CIPHER_VERSION,
        sanitizedPayload,
      );
      item.entry = {
        ...item.entry,
        payload: sanitizedPayload,
        localHash: nextHash,
        ...(item.itemId === 'ai_models'
          ? { listItemIds: extractListItemIds(sanitizedPayload as AIModel[]) }
          : {}),
      };
      item.op = {
        ...item.op,
        ciphertextBase64: nextCipher,
      };
    }
  }

  private filterOutRemoteDeleted(
    items: QueuedBatchItem[],
    remoteDeletedBookIds: ReadonlySet<string>,
  ): QueuedBatchItem[] {
    if (remoteDeletedBookIds.size === 0) return items;
    return items.filter((item) => item.bookId === null || !remoteDeletedBookIds.has(item.bookId));
  }

  private applyBatchConflictResolution(
    resolution: BatchConflictResolution,
    target: QueuedBatchItem,
    activeItems: QueuedBatchItem[],
    liveMetaMap: Map<string, CloudVaultItemSyncState>,
    remoteDeletedBookIds: Set<string>,
  ): QueuedBatchItem[] {
    if (resolution.action !== 'drop') {
      if (resolution.updatedMeta) {
        liveMetaMap.set(target.vaultKey, resolution.updatedMeta);
      }
      return activeItems;
    }

    if (resolution.deletedBookId) {
      remoteDeletedBookIds.add(resolution.deletedBookId);
      for (const [k, v] of liveMetaMap.entries()) {
        if (v.bookId === resolution.deletedBookId) liveMetaMap.delete(k);
      }
      return activeItems.filter((item) => item.bookId !== resolution.deletedBookId);
    }

    if (resolution.updatedMeta) {
      liveMetaMap.set(target.vaultKey, resolution.updatedMeta);
    } else {
      liveMetaMap.delete(target.vaultKey);
    }
    return activeItems.filter((item) => item !== target);
  }

  private collectBatchConflictTargets(
    conflictList: ReadonlyArray<{ index: number; current: CloudVaultItemRecord | null }>,
    activeItems: QueuedBatchItem[],
    retriesByKey: Map<string, number>,
  ): Array<{ target: QueuedBatchItem; current: CloudVaultItemRecord | null }> {
    // 先将所有冲突索引快照为对象引用，避免前序条目的 drop 改变数组下标
    const seenTargets = new Set<QueuedBatchItem>();
    const conflictTargets: Array<{
      target: QueuedBatchItem;
      current: CloudVaultItemRecord | null;
    }> = [];
    for (const conflictEntry of conflictList) {
      const target = activeItems[conflictEntry.index];
      if (!target) {
        throw new Error('云端批量同步返回了未知冲突索引');
      }
      if (seenTargets.has(target)) continue;
      seenTargets.add(target);
      // 按条目独立计次重试预算，避免多条旧版本条目共享总次数导致误败
      const itemRetries = (retriesByKey.get(target.vaultKey) ?? 0) + 1;
      retriesByKey.set(target.vaultKey, itemRetries);
      if (itemRetries > MAX_CONFLICT_RETRIES) {
        throw new Error(`云端同步版本冲突（${target.vaultKey}），请重试同步`);
      }
      conflictTargets.push({ target, current: conflictEntry.current });
    }
    return conflictTargets;
  }

  private async applyBatchConflictRound(
    conflictTargets: ReadonlyArray<{
      target: QueuedBatchItem;
      current: CloudVaultItemRecord | null;
    }>,
    activeItems: QueuedBatchItem[],
    liveMetaMap: Map<string, CloudVaultItemSyncState>,
    recreatedBookIds: Set<string>,
    remoteDeletedBookIds: Set<string>,
  ): Promise<QueuedBatchItem[]> {
    let nextItems = activeItems;
    const wasSyncingApiKeys = this.getEffectivePolicy().syncApiKeys;

    for (const { target, current } of conflictTargets) {
      // 若同轮前序书籍删除已整书移除了该子条目，则跳过
      if (!nextItems.includes(target)) continue;
      const resolution = await this.resolveSingleBatchConflict(
        target,
        current,
        liveMetaMap.get(target.vaultKey),
        recreatedBookIds,
        liveMetaMap,
        nextItems,
      );
      nextItems = this.applyBatchConflictResolution(
        resolution,
        target,
        nextItems,
        liveMetaMap,
        remoteDeletedBookIds,
      );
      if (nextItems.length === 0) {
        return nextItems;
      }
    }

    // 若本轮任一冲突（如 settings 冲突）采纳了远端关闭密钥同步策略，立即重新净化同批其余待上传模型/设置
    if (wasSyncingApiKeys && !this.getEffectivePolicy().syncApiKeys) {
      await this.resanitizePendingItemsForOptOut(nextItems);
    }
    return nextItems;
  }

  private async pushBatchWithConflictRetry(
    batchItems: QueuedBatchItem[],
    existingMap: ReadonlyMap<string, CloudVaultItemSyncState>,
    recreatedBookIds: Set<string>,
    remoteDeletedBookIds: Set<string>,
  ): Promise<{ latestSeq: number; pushedCount: number; storageUsedBytes?: number }> {
    const retriesByKey = new Map<string, number>();
    const liveMetaMap = new Map(existingMap);
    let activeItems = batchItems;
    const maxLoopCount = batchItems.length * (MAX_CONFLICT_RETRIES + 1);

    for (let step = 0; step < maxLoopCount; step += 1) {
      this.assertSessionActive();
      // 每次提交前复核书籍删除意图，避免并发删书后旧快照把已删书籍重新推回云端
      activeItems = this.filterOutRemoteDeleted(
        await this.filterBatchAgainstDeletedBooks(activeItems),
        remoteDeletedBookIds,
      );
      if (activeItems.length === 0) {
        return { latestSeq: 0, pushedCount: 0 };
      }

      const res = await this.api.batchOps(activeItems.map((b) => b.op));
      this.assertSessionActive();
      if (res.status === 'ok') {
        await this.commitAppliedBatch(activeItems, res.applied, liveMetaMap);
        return {
          latestSeq: res.latestSeq,
          pushedCount: res.applied.length,
          storageUsedBytes: res.storageUsedBytes,
        };
      }

      const conflictList =
        res.conflicts && res.conflicts.length > 0
          ? res.conflicts
          : res.conflict
            ? [res.conflict]
            : [];
      if (conflictList.length === 0) {
        throw new Error('云端同步返回版本冲突但缺少冲突详情，请重试同步');
      }

      const conflictTargets = this.collectBatchConflictTargets(
        conflictList,
        activeItems,
        retriesByKey,
      );
      activeItems = await this.applyBatchConflictRound(
        conflictTargets,
        activeItems,
        liveMetaMap,
        recreatedBookIds,
        remoteDeletedBookIds,
      );
      if (activeItems.length === 0) {
        return { latestSeq: 0, pushedCount: 0 };
      }
    }

    throw new Error('云端同步冲突重试次数已耗尽');
  }

  private async reconcileSingleFetchedChapterRecord(
    bookId: string,
    rec: CloudVaultItemRecord,
    entry: PendingSnapshotEntry,
    recreatedBookIds: Set<string>,
    metaUpdates: CloudVaultItemSyncState[],
    refreshedEntries: Map<string, PendingSnapshotEntry>,
    removedKeys: Set<string>,
  ): Promise<void> {
    if (rec.deleted) {
      const resolved = await this.resolveDeletedRemoteChapterConflict(
        entry,
        rec,
        undefined,
        recreatedBookIds,
      );
      if (resolved.acceptRemoteDeletion) {
        removedKeys.add(rec.key);
        return;
      }
      metaUpdates.push(toSyncState(rec, { dirty: true, recreatedLocally: true }));
      return;
    }

    if (!rec.ciphertextBase64) return;
    const applied = await this.applyRemoteChapter(rec, undefined);
    if (!applied) return;

    metaUpdates.push(
      toSyncState(rec, {
        localHash: applied.localHash,
        chapterSourceHash: applied.chapterSourceHash,
        remoteNeedsFetch: false,
        dirty: applied.dirty,
      }),
    );

    if (applied.dirty || applied.localHash !== entry.localHash) {
      const latestParagraphs = await this.adapter.loadChapterContent(bookId, rec.itemId);
      if (latestParagraphs !== undefined) {
        const latestPayload: CloudChapterPayload = {
          bookId,
          chapterId: rec.itemId,
          paragraphs: latestParagraphs,
        };
        refreshedEntries.set(rec.key, {
          ...entry,
          payload: latestPayload,
          localHash: await sha256HexString(canonicalStringify(latestPayload)),
          chapterSourceHash: await computeChapterSourceHash(latestParagraphs),
        });
      }
    }
  }

  private async reconcileUntrackedBookChapters(
    bookId: string,
    untrackedChapters: PendingSnapshotEntry[],
    recreatedBookIds: Set<string>,
  ): Promise<{
    supported: boolean;
    refreshedEntries: Map<string, PendingSnapshotEntry>;
    removedKeys: Set<string>;
  }> {
    const refreshedEntries = new Map<string, PendingSnapshotEntry>();
    const removedKeys = new Set<string>();
    const entryByKey = new Map(untrackedChapters.map((entry) => [entry.vaultKey, entry]));

    const remoteChapters = await this.api.listBookChapters(bookId);
    this.assertSessionActive();
    await this.persistBookRemoteChapterIds(
      bookId,
      remoteChapters.filter((ch) => !ch.deleted).map((ch) => ch.itemId),
    );
    const pendingKeys = remoteChapters
      .filter((ch) => !ch.deleted && entryByKey.has(ch.key))
      .map((ch) => ch.key);

    while (pendingKeys.length > 0) {
      this.assertSessionActive();
      const chunk = pendingKeys.splice(0, MAX_BATCH_OPS);
      const res = await this.api.batchGetItems(chunk);
      this.assertSessionActive();
      if (!res.supported) {
        return { supported: false, refreshedEntries, removedKeys };
      }

      const metaUpdates: CloudVaultItemSyncState[] = [];
      for (const rec of res.items) {
        const entry = entryByKey.get(rec.key);
        if (!entry) continue;
        await this.reconcileSingleFetchedChapterRecord(
          bookId,
          rec,
          entry,
          recreatedBookIds,
          metaUpdates,
          refreshedEntries,
          removedKeys,
        );
      }
      await this.putMetaItemsChecked(metaUpdates);

      if (res.truncatedKeys?.length) {
        // 防御性进度守卫：若单次响应未消耗任何键，中止预拉取回退至批量推送冲突路径
        if (res.items.length === 0 && res.missingKeys.length === 0) {
          return { supported: false, refreshedEntries, removedKeys };
        }
        pendingKeys.unshift(...res.truncatedKeys);
      }
    }

    return { supported: true, refreshedEntries, removedKeys };
  }

  private async refreshBookMemoryEntries(
    bookId: string,
    activeEntries: PendingSnapshotEntry[],
  ): Promise<PendingSnapshotEntry[]> {
    const rawMemories = await this.adapter.getBookMemories(bookId);
    this.assertSessionActive();
    const normalized = normalizeMemoriesForSync({ [bookId]: rawMemories })[bookId] ?? [];
    const nextMemoryEntries: PendingSnapshotEntry[] = [];
    for (const mem of normalized) {
      nextMemoryEntries.push({
        vaultKey: cloudMemoryKey(bookId, mem.id),
        kind: 'memory',
        bookId,
        itemId: mem.id,
        payload: mem,
        localHash: await sha256HexString(canonicalStringify(mem)),
      });
    }
    return [
      ...activeEntries.filter((entry) => !(entry.kind === 'memory' && entry.bookId === bookId)),
      ...nextMemoryEntries,
    ];
  }

  private async markBookChaptersReconciled(
    bookKey: string,
    fallbackMeta: CloudVaultItemSyncState,
  ): Promise<boolean> {
    const latestBookMeta = (await CloudVaultMetaService.getItem(bookKey)) ?? fallbackMeta;
    this.assertSessionActive();
    if (latestBookMeta.deletedLocally) return false;
    await this.putMetaItemsChecked([{ ...latestBookMeta, chaptersReconciled: true }]);
    return true;
  }

  private async reconcileUntrackedItemsForBook(
    bookId: string,
    bookMeta: CloudVaultItemSyncState,
    activeEntries: PendingSnapshotEntry[],
    existingMap: ReadonlyMap<string, CloudVaultItemSyncState>,
    recreatedBookIds: Set<string>,
    batchGetSupported: boolean,
  ): Promise<{
    nextEntries: PendingSnapshotEntry[];
    batchGetSupported: boolean;
    metaChanged: boolean;
  }> {
    let nextEntries = activeEntries;
    let supported = batchGetSupported;
    let metaChanged = false;

    const hasUntrackedMemories = nextEntries.some(
      (entry) =>
        entry.kind === 'memory' && entry.bookId === bookId && !existingMap.has(entry.vaultKey),
    );
    if (bookMeta.memoriesHydrated === false && hasUntrackedMemories) {
      await this.fetchBookMemories(bookId);
      nextEntries = await this.refreshBookMemoryEntries(bookId, nextEntries);
      metaChanged = true;
    }

    if (bookMeta.chaptersReconciled !== false) {
      return { nextEntries, batchGetSupported: supported, metaChanged };
    }

    const bookKey = cloudBookKey(bookId);
    const untrackedChapters = nextEntries.filter(
      (entry) =>
        entry.kind === 'chapter' && entry.bookId === bookId && !existingMap.has(entry.vaultKey),
    );
    if (untrackedChapters.length === 0) {
      if (await this.markBookChaptersReconciled(bookKey, bookMeta)) {
        metaChanged = true;
      }
      return { nextEntries, batchGetSupported: supported, metaChanged };
    }
    if (!supported) {
      return { nextEntries, batchGetSupported: false, metaChanged };
    }

    const chapterResult = await this.reconcileUntrackedBookChapters(
      bookId,
      untrackedChapters,
      recreatedBookIds,
    );
    if (!chapterResult.supported) {
      supported = false;
    } else {
      await this.markBookChaptersReconciled(bookKey, bookMeta);
    }
    if (chapterResult.removedKeys.size > 0 || chapterResult.refreshedEntries.size > 0) {
      nextEntries = nextEntries
        .filter((entry) => !chapterResult.removedKeys.has(entry.vaultKey))
        .map((entry) => chapterResult.refreshedEntries.get(entry.vaultKey) ?? entry);
    }
    return { nextEntries, batchGetSupported: supported, metaChanged: true };
  }

  /**
   * 退出重登或既有本地书库冷启动（`bootstrapFromCloud`）后，在盲目以 `expectedVersion: 0` 推送前，
   * 对远端已存在书籍的未追踪本地记忆与章节执行只读批量对账合并，消除全量 409 风暴与无效重写。
   */
  private async reconcileUntrackedItemsForExistingRemoteBooks(
    activeEntries: PendingSnapshotEntry[],
    existingMap: Map<string, CloudVaultItemSyncState>,
    activeBookIds: ReadonlySet<string>,
    recreatedBookIds: Set<string>,
  ): Promise<PendingSnapshotEntry[]> {
    let nextEntries = activeEntries;
    let batchGetSupported = true;
    let metaChanged = false;

    for (const bookId of activeBookIds) {
      const bookMeta = existingMap.get(cloudBookKey(bookId));
      const isRemoteBook =
        bookMeta !== undefined &&
        bookMeta.version > 0 &&
        !bookMeta.deletedLocally &&
        !bookMeta.recreatedLocally &&
        !recreatedBookIds.has(bookId);
      if (!isRemoteBook) continue;

      const bookResult = await this.reconcileUntrackedItemsForBook(
        bookId,
        bookMeta,
        nextEntries,
        existingMap,
        recreatedBookIds,
        batchGetSupported,
      );
      nextEntries = bookResult.nextEntries;
      batchGetSupported = bookResult.batchGetSupported;
      metaChanged = metaChanged || bookResult.metaChanged;
    }

    if (metaChanged) {
      const refreshed = await this.loadMetaSnapshot();
      existingMap.clear();
      for (const [k, v] of refreshed.existingMap.entries()) {
        existingMap.set(k, v);
      }
    }

    return nextEntries;
  }

  /**
   * 增量扫描本地改动（含删除墓碑）并批量加密推送至云端（单批 ≤ 50 条、≤ 3.2 MB）。
   * 推送前先持久化 dirty / deletedLocally 标记；若触发 507 配额或全站 5 GB 熔断，本地脏队列原样保留不丢失。
   */
  async pushLocalSnapshot(): Promise<CloudSyncPushResult> {
    this.assertSessionActive();
    const snapshot = await this.collectLocalSnapshot();
    const { existingMap } = await this.loadMetaSnapshot();

    const deletedBooks = await this.flushDeletedBooks(snapshot.bookIds, existingMap);
    let activeEntries = snapshot.entries.filter(
      (entry) => entry.bookId === null || !deletedBooks.deletedBookIds.has(entry.bookId),
    );
    const activeBookIds = new Set(
      [...snapshot.bookIds].filter((id) => !deletedBooks.deletedBookIds.has(id)),
    );
    const activeBookChapterKeys = new Set(
      [...snapshot.bookChapterKeys].filter((key) => {
        const bookId = key.split(':')[1];
        return !bookId || !deletedBooks.deletedBookIds.has(bookId);
      }),
    );

    const recreatedBookIds = new Set<string>();
    for (const item of existingMap.values()) {
      if (item.kind === 'book' && item.recreatedLocally) {
        recreatedBookIds.add(item.itemId);
      }
    }
    const remoteDeletedBookIds = new Set<string>();

    activeEntries = await this.reconcileUntrackedItemsForExistingRemoteBooks(
      activeEntries,
      existingMap,
      activeBookIds,
      recreatedBookIds,
    );

    const { dirtyPuts, dirtyDeletes, dirtyMetaToPersist } = this.buildDirtyQueue(
      activeEntries,
      existingMap,
      activeBookIds,
      activeBookChapterKeys,
      recreatedBookIds,
    );

    if (dirtyPuts.length === 0 && dirtyDeletes.length === 0) {
      return {
        latestSeq: 0,
        pushedCount: deletedBooks.pushedCount,
        ...(deletedBooks.storageUsedBytes !== undefined
          ? { storageUsedBytes: deletedBooks.storageUsedBytes }
          : {}),
      };
    }

    // 落盘前再核对一次是否出现并发删书，避免覆盖刚写入的 deletedLocally / confirmedDeleteSeq 状态
    const newlyDeleted = await this.collectActiveDeletedBookIds(
      dirtyMetaToPersist
        .filter((m) => !m.deletedLocally && m.bookId !== null)
        .map((m) => m.bookId!),
    );
    const safeMetaToPersist = dirtyMetaToPersist.filter(
      (m) => m.deletedLocally || m.bookId === null || !newlyDeleted.has(m.bookId),
    );
    const safeDirtyPuts = dirtyPuts.filter(
      (p) => p.entry.bookId === null || !newlyDeleted.has(p.entry.bookId),
    );

    const dirtyPutsToEncrypt: Array<{
      entry: PendingSnapshotEntry;
      expectedVersion: number;
      policyGuardOnly?: boolean;
    }> = [...safeDirtyPuts];

    // 若本次仅推送含非空 API Key 的 ai_models 且当前策略仍为开启同步，在同批首位附加 singleton:settings 乐观锁前置条件：
    // 一旦他端已关闭密钥同步并推进 settings 版本，DO 原子事务会直接 409 回滚整批，在冲突分支采纳关闭策略并重净化模型后再重试。
    const settingsKey = cloudSingletonKey('settings');
    const modelsKey = cloudSingletonKey('ai_models');
    const hasKeyedModelsPut =
      this.getEffectivePolicy().syncApiKeys &&
      dirtyPutsToEncrypt.some(
        (p) =>
          p.entry.vaultKey === modelsKey &&
          Array.isArray(p.entry.payload) &&
          (p.entry.payload as AIModel[]).some((m) => Boolean(m.apiKey?.trim())),
      );
    if (hasKeyedModelsPut && !dirtyPutsToEncrypt.some((p) => p.entry.vaultKey === settingsKey)) {
      const settingsEntry = activeEntries.find((e) => e.vaultKey === settingsKey);
      if (settingsEntry) {
        const existingSettings = existingMap.get(settingsKey);
        dirtyPutsToEncrypt.unshift({
          entry: settingsEntry,
          expectedVersion: existingSettings?.version ?? 0,
          policyGuardOnly: true,
        });
      }
    }

    // 先落盘 dirty / deletedLocally 状态，确保网络中断或 507 熔断时脏队列不丢失
    await this.putMetaItemsChecked(safeMetaToPersist);

    let latestSeq = 0;
    let pushedCount = deletedBooks.pushedCount;
    let storageUsedBytes = deletedBooks.storageUsedBytes;

    const batches = await this.encryptAndChunkDirtyItems(dirtyPutsToEncrypt, dirtyDeletes);
    let wasSyncingApiKeys = this.getEffectivePolicy().syncApiKeys;
    for (let i = 0; i < batches.length; i += 1) {
      const remainingItems = this.filterOutRemoteDeleted(batches[i]!, remoteDeletedBookIds);
      if (remainingItems.length === 0) continue;

      const committed = await this.pushBatchWithConflictRetry(
        remainingItems,
        existingMap,
        recreatedBookIds,
        remoteDeletedBookIds,
      );
      latestSeq = Math.max(latestSeq, committed.latestSeq);
      if (committed.storageUsedBytes !== undefined) {
        storageUsedBytes = committed.storageUsedBytes;
      }
      pushedCount += committed.pushedCount;
      if (wasSyncingApiKeys && !this.getEffectivePolicy().syncApiKeys) {
        for (const remainingBatch of batches.slice(i + 1)) {
          await this.resanitizePendingItemsForOptOut(remainingBatch);
        }
        wasSyncingApiKeys = false;
      }
    }

    return {
      latestSeq,
      pushedCount,
      ...(storageUsedBytes !== undefined ? { storageUsedBytes } : {}),
    };
  }

  async deleteBookRemote(bookId: string): Promise<{ latestSeq: number; storageUsedBytes: number }> {
    this.assertSessionActive();
    const bookKey = cloudBookKey(bookId);
    const prevBookMeta = await CloudVaultMetaService.getItem(bookKey);
    this.assertSessionActive();
    const res = await this.api.deleteBookCascade(bookId);
    this.assertSessionActive();
    // 删云请求在途期间用户可能已点击撤销恢复：重读最新元数据与本地书库，绝不覆盖重建意图
    const latestBookMeta = await CloudVaultMetaService.getItem(bookKey);
    this.assertSessionActive();
    const restoredDuringDelete =
      Boolean(latestBookMeta?.recreatedLocally) ||
      this.adapter.getBooks().some((b) => b.id === bookId);

    await CloudVaultMetaService.deleteItemsForBook(bookId);
    if (res.deletedCount > 0 || res.latestSeq > 0) {
      const baseVersion = Math.max(prevBookMeta?.version ?? 0, latestBookMeta?.version ?? 0);
      await this.putMetaItemsChecked([
        {
          key: cloudMetaItemStoreKey(bookKey),
          vaultKey: bookKey,
          kind: 'book',
          bookId,
          itemId: bookId,
          version: baseVersion + (res.deletedCount > 0 ? 1 : 0),
          seq: res.latestSeq,
          confirmedDeleteSeq: res.latestSeq,
          ...(restoredDuringDelete ? { recreatedLocally: true } : {}),
          remoteNeedsFetch: false,
          dirty: restoredDuringDelete,
          deletedLocally: false,
          updatedAt: Date.now(),
        },
      ]);
    }
    return { latestSeq: res.latestSeq, storageUsedBytes: res.storageUsedBytes };
  }

  private async preparePurgeSettingsOp(
    remoteSettingsRes: Awaited<ReturnType<CloudApiClient['getItem']>>,
    nextPolicy: CloudSyncPolicy,
  ): Promise<{
    op: CloudBatchOperation;
    wireHash: string;
    remoteRevived: AppSettings | null;
  }> {
    const settingsKey = cloudSingletonKey('settings');
    let settingsSource = stripAppSettingsLocalFields(this.adapter.getSettings());
    let expectedVersion = 0;
    let remoteRevived: AppSettings | null = null;
    if (remoteSettingsRes.status === 'ok' && remoteSettingsRes.item.ciphertextBase64) {
      expectedVersion = remoteSettingsRes.item.version;
      const decrypted = await this.decryptRecordPayload<CloudSettingsWirePayload>(
        remoteSettingsRes.item,
      );
      const { settings: remoteCleanRaw } = extractCloudSyncPolicy(decrypted);
      const remoteNorm = stripAppSettingsLocalFields(remoteCleanRaw);
      remoteRevived = {
        ...remoteNorm,
        lastEdited: new Date(remoteNorm.lastEdited),
      };
      settingsSource = mergeSettingsForCloud(settingsSource, remoteRevived, {
        preserveLocalApiKeys: true,
      });
    }
    const settingsWire = buildSettingsWirePayload(settingsSource, nextPolicy);
    const wireHash = await sha256HexString(canonicalStringify(settingsWire));
    const ciphertextBase64 = await encryptVaultItem(
      this.vaultKey,
      this.userId,
      settingsKey,
      CURRENT_CIPHER_VERSION,
      settingsWire,
    );
    return {
      op: {
        op: 'put',
        key: settingsKey,
        ciphertextBase64,
        cipherVersion: CURRENT_CIPHER_VERSION,
        expectedVersion,
      },
      wireHash,
      remoteRevived,
    };
  }

  private async preparePurgeModelsOp(
    remoteModelsRes: Awaited<ReturnType<CloudApiClient['getItem']>>,
    existingModelsMeta: CloudVaultItemSyncState | undefined,
    nextPolicy: CloudSyncPolicy,
  ): Promise<{
    op: CloudBatchOperation;
    wireHash: string;
    listItemIds: string[];
    remoteStripped: AIModel[] | null;
  } | null> {
    const modelsKey = cloudSingletonKey('ai_models');
    const localModels = sortAIModelsById(this.adapter.getAIModels());
    let modelsSource: AIModel[] | null = null;
    let expectedVersion = 0;
    let remoteStripped: AIModel[] | null = null;
    if (remoteModelsRes.status === 'ok' && remoteModelsRes.item.ciphertextBase64) {
      expectedVersion = remoteModelsRes.item.version;
      const remoteModels = sortAIModelsById(
        await this.decryptRecordPayload<AIModel[]>(remoteModelsRes.item),
      );
      remoteStripped = stripAIModelsApiKeys(remoteModels);
      modelsSource = mergeAIModelsForCloud(localModels, remoteStripped, {
        ...resolveListBaselineIds(existingModelsMeta),
        preserveLocalApiKeys: true,
      });
    } else if (localModels.length > 0) {
      modelsSource = localModels;
    }
    if (modelsSource === null) return null;

    const modelsWire = buildAIModelsWirePayload(modelsSource, nextPolicy);
    const wireHash = await sha256HexString(canonicalStringify(modelsWire));
    const ciphertextBase64 = await encryptVaultItem(
      this.vaultKey,
      this.userId,
      modelsKey,
      CURRENT_CIPHER_VERSION,
      modelsWire,
    );
    return {
      op: {
        op: 'put',
        key: modelsKey,
        ciphertextBase64,
        cipherVersion: CURRENT_CIPHER_VERSION,
        expectedVersion,
      },
      wireHash,
      listItemIds: extractListItemIds(modelsWire),
      remoteStripped,
    };
  }

  private async reconcileLocalStateAfterPurge(params: {
    nextPolicy: CloudSyncPolicy;
    settingsWireHash: string;
    remoteSettingsRevived: AppSettings | null;
    modelsWireHash: string | null;
    remoteModelsStripped: AIModel[] | null;
    existingModelsMeta: CloudVaultItemSyncState | undefined;
  }): Promise<{ settingsDirty: boolean; modelsDirty: boolean }> {
    this.assertSessionActive();
    if (params.remoteSettingsRevived) {
      const latestLocalSettingsRaw = this.adapter.getSettings();
      const latestLocalSettingsNorm = stripAppSettingsLocalFields(latestLocalSettingsRaw);
      const mergedAfterPurge = mergeSettingsForCloud(
        latestLocalSettingsNorm,
        params.remoteSettingsRevived,
        { preserveLocalApiKeys: true },
      );
      await this.adapter.applySettings(
        preserveLocalSettingsApiKeys(mergedAfterPurge, latestLocalSettingsRaw),
      );
      this.assertSessionActive();
    }
    const finalSettingsWireHash = await sha256HexString(
      canonicalStringify(buildSettingsWirePayload(this.adapter.getSettings(), params.nextPolicy)),
    );
    const settingsDirty = finalSettingsWireHash !== params.settingsWireHash;

    let modelsDirty = false;
    if (params.modelsWireHash !== null) {
      if (params.remoteModelsStripped) {
        const latestLocalModels = sortAIModelsById(this.adapter.getAIModels());
        const mergedModelsAfterPurge = mergeAIModelsForCloud(
          latestLocalModels,
          params.remoteModelsStripped,
          {
            ...resolveListBaselineIds(params.existingModelsMeta),
            preserveLocalApiKeys: true,
          },
        );
        await this.adapter.applyAIModels(mergedModelsAfterPurge);
        this.assertSessionActive();
      }
      const finalModelsWireHash = await sha256HexString(
        canonicalStringify(buildAIModelsWirePayload(this.adapter.getAIModels(), params.nextPolicy)),
      );
      modelsDirty = finalModelsWireHash !== params.modelsWireHash;
    }
    return { settingsDirty, modelsDirty };
  }

  /**
   * 关闭云端 API Key 同步并原地净化重写远端 `singleton:settings` 与 `singleton:ai_models`：
   * - 保留全部模型配置（含 `customHeaders`）与普通应用设置，仅抹除 `AIModel.apiKey`、`tavilyApiKey`、`firecrawlApiKey` 与 `apiKeysUpdatedAt`；
   * - 在 `singleton:settings` 写入 `__cloudSyncPolicy: { syncApiKeys: false, updatedAt }` 阻止其他设备后续回传；
   * - 本机所有 API Key 原样保留不受任何影响。
   */
  async purgeRemoteApiKeys(updatedAt = Date.now()): Promise<{
    purged: boolean;
    latestSeq: number;
    storageUsedBytes?: number;
  }> {
    this.assertSessionActive();
    const nextPolicy: CloudSyncPolicy = { syncApiKeys: false, updatedAt };
    const settingsKey = cloudSingletonKey('settings');
    const modelsKey = cloudSingletonKey('ai_models');

    for (let attempt = 0; attempt < MAX_CONFLICT_RETRIES; attempt++) {
      this.assertSessionActive();
      const [remoteSettingsRes, remoteModelsRes, existingSettingsMeta, existingModelsMeta] =
        await Promise.all([
          this.api.getItem(settingsKey),
          this.api.getItem(modelsKey),
          CloudVaultMetaService.getItem(settingsKey),
          CloudVaultMetaService.getItem(modelsKey),
        ]);
      this.assertSessionActive();

      const settingsPrep = await this.preparePurgeSettingsOp(remoteSettingsRes, nextPolicy);
      const modelsPrep = await this.preparePurgeModelsOp(
        remoteModelsRes,
        existingModelsMeta,
        nextPolicy,
      );

      const ops: CloudBatchOperation[] = [settingsPrep.op];
      const preparedMeta = new Map<string, { localHash: string; listItemIds?: string[] }>([
        [settingsKey, { localHash: settingsPrep.wireHash }],
      ]);
      if (modelsPrep) {
        ops.push(modelsPrep.op);
        preparedMeta.set(modelsKey, {
          localHash: modelsPrep.wireHash,
          listItemIds: modelsPrep.listItemIds,
        });
      }

      const res = await this.api.batchOps(ops);
      if (res.status === 'conflict') continue;

      // 将已合并写入云端的远端非密钥数据与请求在途期间最新本机状态再次合并回写，并保留未上传差异为脏状态
      const { settingsDirty, modelsDirty } = await this.reconcileLocalStateAfterPurge({
        nextPolicy,
        settingsWireHash: settingsPrep.wireHash,
        remoteSettingsRevived: settingsPrep.remoteRevived,
        modelsWireHash: modelsPrep?.wireHash ?? null,
        remoteModelsStripped: modelsPrep?.remoteStripped ?? null,
        existingModelsMeta,
      });

      const metaUpdates = res.applied.map((applied) => {
        const info = preparedMeta.get(applied.key);
        const prev = applied.key === settingsKey ? existingSettingsMeta : existingModelsMeta;
        const dirty =
          applied.key === settingsKey
            ? settingsDirty
            : applied.key === modelsKey
              ? modelsDirty
              : false;
        return toSyncState(applied, {
          etag: prev?.etag,
          localHash: info?.localHash,
          listItemIds: info?.listItemIds,
          dirty,
        });
      });
      await this.putMetaItemsChecked(metaUpdates);
      await this.updateEffectivePolicy(nextPolicy);

      return {
        purged: true,
        latestSeq: res.latestSeq,
        storageUsedBytes: res.storageUsedBytes,
      };
    }

    throw new Error('清除云端 API 密钥时遇到并发冲突，请重试');
  }

  /**
   * 完整双向同步入口：冷启动走 bootstrap，常规走 delta changes，再批量推送本地脏变更。
   * 注意：`latestSeq` 仅返回已完整消费的拉取游标，绝不快进到推送响应的全局 seq（避免跳过并发他端写入）。
   */
  async syncBidirectional(
    lastSyncedSeq: number,
    options?: { onPullCompleted?: (pull: CloudSyncPullResult) => Promise<void> | void },
  ): Promise<{
    latestSeq: number;
    pulledCount: number;
    invalidatedChapters: number;
    pushedCount: number;
    storageUsedBytes?: number;
    bootstrapped?: boolean;
  }> {
    this.assertSessionActive();
    const pull =
      lastSyncedSeq === 0 ? await this.bootstrapFromCloud() : await this.pullChanges(lastSyncedSeq);
    this.assertSessionActive();
    if (options?.onPullCompleted) {
      await options.onPullCompleted(pull);
      this.assertSessionActive();
    }
    const push = await this.pushLocalSnapshot();
    this.assertSessionActive();
    const mergedStorageBytes = push.storageUsedBytes ?? pull.storageUsedBytes;
    return {
      latestSeq: pull.latestSeq,
      pulledCount: pull.appliedCount,
      invalidatedChapters: pull.invalidatedChapters,
      pushedCount: push.pushedCount,
      ...(mergedStorageBytes !== undefined ? { storageUsedBytes: mergedStorageBytes } : {}),
      ...(pull.bootstrapped ? { bootstrapped: true } : {}),
    };
  }
}
