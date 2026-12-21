export type CloudKdfAlg = 'pbkdf2-sha256' | 'argon2id';
export type CloudPlatform = 'web' | 'electron' | 'mobile';
export type CloudOtpPurpose = 'register' | 'vault_reset';
export type CloudStorageDriver = 'durable-object' | 'remote-http';
export type CloudVaultItemKind = 'singleton' | 'book' | 'chapter' | 'memory';
export type CloudSingletonName = 'settings' | 'ai_models' | 'cover_history';

export const DEFAULT_CLOUD_API_ENDPOINT = 'https://api.tsukuyomi.rozx.moe';
export const DEFAULT_CLOUD_SYNC_INTERVAL_MS = 300_000;
export const DEFAULT_PBKDF2_ITERATIONS = 600_000;
export const CURRENT_CIPHER_VERSION = 1;

export interface CloudPbkdf2Params {
  iterations: number;
}

export interface CloudArgon2idParams {
  memoryKiB: number;
  iterations: number;
  parallelism: number;
}

export type CloudKdfParams = CloudPbkdf2Params | CloudArgon2idParams;

export interface CloudKdfDescriptor {
  kdfAlg: CloudKdfAlg;
  kdfParams: CloudKdfParams;
  kdfSalt: string; // base64
}

export interface CloudVaultCryptoMaterial extends CloudKdfDescriptor {
  wrappedVaultKey: string; // base64 AES-GCM envelope
  keyVersion: number;
}

export interface CloudUserProfile {
  id: string;
  email: string;
  role: 'user' | 'admin';
  planId: string;
  quotaBytes: number;
  storageUsedBytes: number;
}

export interface CloudSessionInfo {
  id: string;
  deviceName: string | null;
  platform: CloudPlatform;
  current: boolean;
  lastUsedAt: number;
  createdAt: number;
  expiresAt: number;
}

export interface CloudAccountOverview {
  user: {
    id: string;
    email: string;
    role: 'user' | 'admin';
    status: string;
    createdAt: number;
  };
  plan: {
    id: string;
    name: string;
    quotaBytes: number;
    maxItemBytes: number;
    dailyWriteOpsLimit: number;
    membershipExpiresAt: number | null;
  };
  storage: {
    driver: CloudStorageDriver;
    usedBytes: number;
    doStorageBytes: number;
    logicalContentBytes: number;
    quotaBytes: number;
    latestSeq: number;
    itemCounts: Record<CloudVaultItemKind, number>;
    tombstoneCount: number;
    dailyWriteOpsUsed: number;
    dailyWriteOpsLimit: number;
  };
  system: {
    storageWritePaused: boolean;
  };
}

export interface CloudAuthSessionResponse {
  accessToken: string;
  accessTokenExpiresIn: number;
  refreshToken?: string;
  refreshTokenExpiresAt: number;
  sessionId: string;
  user: CloudUserProfile;
  vaultCrypto: CloudVaultCryptoMaterial;
}

export interface CloudVaultItemMeta {
  key: string;
  kind: CloudVaultItemKind;
  bookId: string | null;
  itemId: string;
  version: number;
  seq: number;
  cipherVersion: number;
  ciphertextSha256: string | null;
  sizeBytes: number;
  deleted: boolean;
  updatedAt: number;
}

export interface CloudVaultItemRecord extends CloudVaultItemMeta {
  ciphertextBase64: string | null;
}

export interface CloudBootstrapResponse {
  latestSeq: number;
  minRetainedSeq: number;
  storageUsedBytes: number;
  singletons: CloudVaultItemRecord[];
  books: CloudVaultItemRecord[];
  bookTombstones?: CloudVaultItemMeta[];
  bookChapterCounts?: Record<string, number>;
  bookMemoryCounts?: Record<string, number>;
}

export interface CloudChangesResponse {
  latestSeq: number;
  minRetainedSeq: number;
  resetRequired: boolean;
  hasMore: boolean;
  changes: CloudVaultItemMeta[];
}

export type CloudBatchOperation =
  | {
      op: 'put';
      key: string;
      ciphertextBase64: string;
      cipherVersion: number;
      expectedVersion: number;
    }
  | {
      op: 'delete';
      key: string;
      expectedVersion?: number;
    };

export interface CloudBatchResponse {
  latestSeq: number;
  applied: CloudVaultItemMeta[];
  storageUsedBytes: number;
}

export interface CloudBatchConflict {
  index: number;
  key: string;
  current: CloudVaultItemRecord | null;
}

export interface CloudBatchGetResponse {
  items: CloudVaultItemRecord[];
  missingKeys: string[];
  truncatedKeys?: string[];
}

export interface CloudConflictErrorBody {
  error: {
    code: 'CONFLICT';
    message: string;
  };
  current?: CloudVaultItemRecord | null;
  item?: CloudVaultItemMeta;
  latestSeq?: number;
  conflict?: CloudBatchConflict;
  conflicts?: CloudBatchConflict[];
}

export type CloudTurnstileAction =
  'otp_send' | 'register' | 'login' | 'recovery_verify' | 'vault_reset';

export interface CloudTurnstileConfig {
  enabled: boolean;
  siteKey: string | null;
}

export interface CloudServerStatusResponse {
  registrationOpen: boolean;
  storageWritePaused: boolean;
  supportedKdfAlgs: CloudKdfAlg[];
  defaultKdf: {
    kdfAlg: CloudKdfAlg;
    kdfParams: CloudKdfParams;
  };
  turnstile?: CloudTurnstileConfig;
}

export interface CloudSyncPolicy {
  syncApiKeys: boolean;
  updatedAt: number;
}

/**
 * Electron 桌面端通过主进程 safeStorage 系统钥匙串保护 32 字节云端 DEK 的桥接接口。
 */
export interface DesktopCloudVaultKeyAPI {
  isAvailable: () => Promise<boolean>;
  encrypt: (rawKeyBase64: string) => Promise<string | null>;
  decrypt: (ciphertextBase64: string) => Promise<string | null>;
}

/**
 * 持久化到 IndexedDB `cloud-sync-meta`（key = 'account'）的非敏感设备配置。
 * 严格零知识约束：明文主密码与明文 `vaultKey` 原始字节绝不出现在本结构中。
 */
export interface CloudSyncPersistedAccount {
  key: 'account';
  email: string;
  userId: string;
  sessionId: string;
  enabled: boolean;
  useCookie: boolean;
  refreshToken?: string;
  lastSyncedSeq: number;
  lastSyncTime: number;
  /** 自动同步间隔（毫秒）；0 表示关闭自动同步 */
  syncInterval?: number;
  /** 是否在此设备持久化受保护的解锁密钥以跨刷新/重启自动解锁（默认 true） */
  rememberDeviceUnlock?: boolean;
  planId: string;
  planName: string;
  quotaBytes: number;
  storageUsedBytes: number;
  storageDriver: CloudStorageDriver;
  storageWritePaused: boolean;
  /** 是否在 Cloud Sync 中同步 API Key（默认 true；关闭时仅剥离 AIModel.apiKey、tavilyApiKey、firecrawlApiKey） */
  syncApiKeys?: boolean;
  /** `syncApiKeys` 策略的最后修改时间戳（毫秒），用于多设备同步收敛防止旧设备回传 */
  syncApiKeysUpdatedAt?: number;
  vaultCrypto: CloudVaultCryptoMaterial;
}

/**
 * 持久化到 IndexedDB `cloud-sync-meta`（key = 'device-unlock'）的本机受保护解锁记录。
 * 仅保存 Electron 系统钥匙串密文或 WebCrypto 不可导出 CryptoKey，绝不保存明文主密码或明文 DEK 原始字节。
 */
export interface CloudDeviceUnlockRecord {
  key: 'device-unlock';
  userId: string;
  backend: 'electron-safe-storage' | 'webcrypto-key';
  encryptedVaultKey?: string;
  cryptoKey?: CryptoKey;
  savedAt: number;
}

/**
 * 持久化到 IndexedDB `cloud-sync-meta`（key = `item:<vaultKey>`）的单条目同步状态。
 */
export interface CloudVaultItemSyncState {
  key: string; // `item:<vaultKey>`
  vaultKey: string;
  kind: CloudVaultItemKind;
  bookId: string | null;
  itemId: string;
  /** 本地内容/哈希对应的已应用远端版本号（作为下次写入的 expectedVersion 基准） */
  version: number;
  /** 远端最新版本号（仅在 remoteNeedsFetch = true、尚未拉取合并时高于 version） */
  remoteVersion?: number;
  seq: number;
  etag?: string;
  /** 远端最新密文 SHA-256 摘要，用于在批量清单差分与导出核验时零字节跳过未变更章节 */
  ciphertextSha256?: string;
  localHash?: string;
  /** 仅用于 chapter 条目：上次已同步基线的正文结构指纹（仅段落 ID + 原文文本，不含译文），用于合并前裁决正文结构 */
  chapterSourceHash?: string;
  /** 仅用于 book 条目：上次已同步基线的卷 ID 清单，用于目录合并时区分新建空卷与已删旧卷 */
  bookVolumeIds?: string[];
  /** 仅用于 book 条目：上次已同步基线的章节 ID 清单，用于目录合并时区分删章与新增 */
  bookChapterIds?: string[];
  /** 仅用于 book 条目：已知在云端活跃存在的章节 ID 清单（空数组表示云端 0 章节正文，undefined 表示尚未获悉） */
  remoteChapterIds?: string[];
  /** 仅用于列表型 singleton（ai_models / cover_history）：上次已同步基线的条目 ID 清单，用于合并时保留删除意图 */
  listItemIds?: string[];
  /** 远端已有新版本，但该章节尚未下载到本地热缓存（打开时按需拉取） */
  remoteNeedsFetch: boolean;
  /** 仅用于 book 条目：标记本设备在最近一次 bootstrap 后是否已完成该书历史记忆预热 */
  memoriesHydrated?: boolean;
  /** 仅用于 book 条目：标记本设备在最近一次 bootstrap 后是否已完成既有本地章节的远端对账 */
  chaptersReconciled?: boolean;
  /** 仅用于 book 条目：本设备已向云端确认级联删除的最高 seq，防止拉取回放旧墓碑误删随后撤销恢复的书籍 */
  confirmedDeleteSeq?: number;
  /** 仅用于 book 条目：标记该书在确认删云后被本地撤销恢复，等待以新版本重新推云 */
  recreatedLocally?: boolean;
  /** 本地存在未推送至远端的变更 */
  dirty: boolean;
  /** 本地已删除，待同步墓碑至远端 */
  deletedLocally: boolean;
  updatedAt: number;
}

/**
 * 持久化到 IndexedDB `cloud-sync-meta`（key = `incomplete:<bookId>`）的本地数据完整性标记。
 * 与认证会话（`account`）和条目同步游标（`item:*`）分离：即使登出云同步，仍保留尚未缓存章节或未预热记忆的标记，
 * 避免离线导出或 Gist 上传将云端缺失数据静默当作空内容输出。
 */
export interface CloudLocalIncompleteBookState {
  key: string; // `incomplete:<bookId>`
  bookId: string;
  /** 该不完整标记归属的云端账号 userId，防止切换至其他账号时被误清除或拿他账号的 404 当作补齐成功 */
  ownerUserId?: string;
  /** 该书历史记忆尚未从云端完整预热 */
  memoriesMissing: boolean;
  /** 该书在云端存在但本机尚未缓存或已失效的章节 ID 清单 */
  pendingChapterIds: string[];
  updatedAt: number;
}

export type CloudExportHydrationPhase = 'checking' | 'memories' | 'chapters';

export interface CloudExportHydrationProgress {
  phase: CloudExportHydrationPhase;
  bookTitle?: string;
  completed: number;
  total: number;
}

export type CloudIncompleteReason = 'cloud_disabled' | 'cloud_locked' | 'different_account';

export interface CloudIncompleteSummary {
  bookCount: number;
  chapterCount: number;
  memoryBookCount: number;
  bookTitles: string[];
  bookIds: string[];
}

export class CloudIncompleteDataError extends Error {
  readonly reason: CloudIncompleteReason;
  readonly summary: CloudIncompleteSummary;

  constructor(reason: CloudIncompleteReason, summary: CloudIncompleteSummary, message: string) {
    super(message);
    this.name = 'CloudIncompleteDataError';
    this.reason = reason;
    this.summary = summary;
  }
}

export type CloudSyncMetaRecord =
  | CloudSyncPersistedAccount
  | CloudDeviceUnlockRecord
  | CloudVaultItemSyncState
  | CloudLocalIncompleteBookState;

export function makeCanonicalVaultEtag(
  version: number,
  sha256: string | null | undefined,
): string | undefined {
  if (version <= 0) return undefined;
  return sha256 ? `"v${version}-${sha256.slice(0, 16)}"` : `"v${version}"`;
}

export function cloudSingletonKey(name: CloudSingletonName): string {
  return `singleton:${name}`;
}

export function cloudBookKey(bookId: string): string {
  return `book:${bookId}`;
}

export function cloudChapterKey(bookId: string, chapterId: string): string {
  return `chapter:${bookId}:${chapterId}`;
}

export function cloudMemoryKey(bookId: string, memoryId: string): string {
  return `memory:${bookId}:${memoryId}`;
}

export function cloudMetaItemStoreKey(vaultKey: string): string {
  return `item:${vaultKey}`;
}

export function cloudIncompleteBookKey(bookId: string): string {
  return `incomplete:${bookId}`;
}
