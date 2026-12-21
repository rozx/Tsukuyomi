import { getDB } from 'src/utils/indexed-db';
import {
  cloudIncompleteBookKey,
  cloudMetaItemStoreKey,
  type CloudLocalIncompleteBookState,
  type CloudSyncMetaRecord,
  type CloudSyncPersistedAccount,
  type CloudVaultItemSyncState,
} from 'src/models/cloud-sync';

const ACCOUNT_KEY = 'account';
const ITEM_KEY_PREFIX = 'item:';
const INCOMPLETE_KEY_PREFIX = 'incomplete:';

function isAccountRecord(record: CloudSyncMetaRecord): record is CloudSyncPersistedAccount {
  return record.key === ACCOUNT_KEY;
}

function isItemRecord(record: CloudSyncMetaRecord): record is CloudVaultItemSyncState {
  return record.key.startsWith(ITEM_KEY_PREFIX);
}

function isIncompleteRecord(record: CloudSyncMetaRecord): record is CloudLocalIncompleteBookState {
  return record.key.startsWith(INCOMPLETE_KEY_PREFIX);
}

function toPlainRecord<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

/**
 * 管理 IndexedDB `cloud-sync-meta` 仓库中的非敏感云同步状态：
 * - 账号连接配置与加密信封（不含明文主密码或解包后的 vaultKey）
 * - 单条目云端版本、seq、etag、脏状态与按需拉取标记
 * - 与会话隔离的本地数据完整性标记（`incomplete:<bookId>`），登出后仍保护离线导出与 Gist 同步
 */
export class CloudVaultMetaService {
  static async loadAccount(): Promise<CloudSyncPersistedAccount | undefined> {
    const db = await getDB();
    const record = await db.get('cloud-sync-meta', ACCOUNT_KEY);
    if (!record || !isAccountRecord(record)) return undefined;
    return record;
  }

  static async saveAccount(account: CloudSyncPersistedAccount): Promise<void> {
    const db = await getDB();
    await db.put('cloud-sync-meta', toPlainRecord({ ...account, key: ACCOUNT_KEY }));
  }

  static async getItem(vaultKey: string): Promise<CloudVaultItemSyncState | undefined> {
    const db = await getDB();
    const record = await db.get('cloud-sync-meta', cloudMetaItemStoreKey(vaultKey));
    if (!record || !isItemRecord(record)) return undefined;
    return record;
  }

  static async putItems(items: CloudVaultItemSyncState[]): Promise<void> {
    if (items.length === 0) return;
    const db = await getDB();
    const tx = db.transaction('cloud-sync-meta', 'readwrite');
    const store = tx.objectStore('cloud-sync-meta');
    for (const item of items) {
      await store.put(toPlainRecord({ ...item, key: cloudMetaItemStoreKey(item.vaultKey) }));
    }
    await tx.done;
  }

  static async deleteItems(vaultKeys: string[]): Promise<void> {
    if (vaultKeys.length === 0) return;
    const db = await getDB();
    const tx = db.transaction('cloud-sync-meta', 'readwrite');
    const store = tx.objectStore('cloud-sync-meta');
    for (const vaultKey of vaultKeys) {
      await store.delete(cloudMetaItemStoreKey(vaultKey));
    }
    await tx.done;
  }

  static async listAllItems(): Promise<CloudVaultItemSyncState[]> {
    const db = await getDB();
    const all = await db.getAll('cloud-sync-meta');
    return all.filter(isItemRecord);
  }

  static async listDirtyItems(): Promise<CloudVaultItemSyncState[]> {
    const all = await this.listAllItems();
    return all.filter((item) => item.dirty || item.deletedLocally);
  }

  static async deleteItemsForBook(bookId: string): Promise<void> {
    const all = await this.listAllItems();
    const targetKeys = all.filter((item) => item.bookId === bookId).map((item) => item.vaultKey);
    await this.deleteItems(targetKeys);
    await this.deleteIncompleteBooks([bookId]);
  }

  static async getIncompleteBook(
    bookId: string,
  ): Promise<CloudLocalIncompleteBookState | undefined> {
    const db = await getDB();
    const record = await db.get('cloud-sync-meta', cloudIncompleteBookKey(bookId));
    if (!record || !isIncompleteRecord(record)) return undefined;
    return record;
  }

  static async listIncompleteBooks(): Promise<CloudLocalIncompleteBookState[]> {
    const db = await getDB();
    const all = await db.getAll('cloud-sync-meta');
    return all.filter(isIncompleteRecord);
  }

  static async putIncompleteBooks(records: CloudLocalIncompleteBookState[]): Promise<void> {
    if (records.length === 0) return;
    const db = await getDB();
    const tx = db.transaction('cloud-sync-meta', 'readwrite');
    const store = tx.objectStore('cloud-sync-meta');
    for (const record of records) {
      await store.put(toPlainRecord({ ...record, key: cloudIncompleteBookKey(record.bookId) }));
    }
    await tx.done;
  }

  static async deleteIncompleteBooks(bookIds: string[]): Promise<void> {
    if (bookIds.length === 0) return;
    const db = await getDB();
    const tx = db.transaction('cloud-sync-meta', 'readwrite');
    const store = tx.objectStore('cloud-sync-meta');
    for (const bookId of bookIds) {
      await store.delete(cloudIncompleteBookKey(bookId));
    }
    await tx.done;
  }

  private static async updateIncompleteBook(
    bookId: string,
    updater: (
      existing: CloudLocalIncompleteBookState,
    ) => { memoriesMissing: boolean; pendingChapterIds: string[] } | null,
    ownerUserId?: string,
  ): Promise<void> {
    const db = await getDB();
    const key = cloudIncompleteBookKey(bookId);
    const existing = await db.get('cloud-sync-meta', key);
    if (!existing || !isIncompleteRecord(existing)) return;
    if (existing.ownerUserId && ownerUserId && existing.ownerUserId !== ownerUserId) {
      return;
    }
    const next = updater(existing);
    if (!next) return;
    if (!next.memoriesMissing && next.pendingChapterIds.length === 0) {
      await db.delete('cloud-sync-meta', key);
      return;
    }
    await db.put(
      'cloud-sync-meta',
      toPlainRecord({
        ...existing,
        memoriesMissing: next.memoriesMissing,
        pendingChapterIds: next.pendingChapterIds,
        updatedAt: Date.now(),
      }),
    );
  }

  static async markIncompleteBookMemoriesHydrated(
    bookId: string,
    ownerUserId?: string,
  ): Promise<void> {
    await this.updateIncompleteBook(
      bookId,
      (existing) =>
        existing.memoriesMissing || existing.pendingChapterIds.length === 0
          ? { memoriesMissing: false, pendingChapterIds: existing.pendingChapterIds }
          : null,
      ownerUserId,
    );
  }

  static async markIncompleteChapterHydrated(
    bookId: string,
    chapterId: string,
    ownerUserId?: string,
  ): Promise<void> {
    await this.markIncompleteChaptersHydrated(bookId, [chapterId], ownerUserId);
  }

  static async markIncompleteChaptersHydrated(
    bookId: string,
    chapterIds: ReadonlyArray<string>,
    ownerUserId?: string,
  ): Promise<void> {
    if (chapterIds.length === 0) return;
    const removeSet = new Set(chapterIds);
    await this.updateIncompleteBook(
      bookId,
      (existing) => {
        const nextPending = existing.pendingChapterIds.filter((id) => !removeSet.has(id));
        if (nextPending.length === existing.pendingChapterIds.length) return null;
        return {
          memoriesMissing: existing.memoriesMissing,
          pendingChapterIds: nextPending,
        };
      },
      ownerUserId,
    );
  }

  static async markItemDeletedLocally(params: {
    vaultKey: string;
    kind: CloudVaultItemSyncState['kind'];
    bookId: string | null;
    itemId: string;
  }): Promise<void> {
    const existing = await this.getItem(params.vaultKey);
    // 未登录或已停用云同步且本地无该条目同步记录时，不写入无意义墓碑
    if (!existing) {
      const account = await this.loadAccount();
      if (!account || !account.enabled) return;
    }
    await this.putItems([
      {
        key: cloudMetaItemStoreKey(params.vaultKey),
        vaultKey: params.vaultKey,
        kind: params.kind,
        bookId: params.bookId,
        itemId: params.itemId,
        version: existing?.version ?? 0,
        seq: existing?.seq ?? 0,
        ...(existing?.etag !== undefined ? { etag: existing.etag } : {}),
        ...(existing?.localHash !== undefined ? { localHash: existing.localHash } : {}),
        remoteNeedsFetch: false,
        dirty: true,
        deletedLocally: true,
        updatedAt: Date.now(),
      },
    ]);
  }

  private static async deleteMatchingRecords(
    predicate: (record: CloudSyncMetaRecord) => boolean,
  ): Promise<void> {
    const db = await getDB();
    const all = await db.getAll('cloud-sync-meta');
    const tx = db.transaction('cloud-sync-meta', 'readwrite');
    const store = tx.objectStore('cloud-sync-meta');
    for (const record of all) {
      if (predicate(record)) {
        await store.delete(record.key);
      }
    }
    await tx.done;
  }

  /**
   * 仅清理同步游标条目（`item:*`），保留账号登录态与本地完整性标记；用于用户清空云端密文库后重置增量游标。
   */
  static async clearItemsOnly(): Promise<void> {
    await this.deleteMatchingRecords(isItemRecord);
  }

  /**
   * 仅清理账号会话（`account`）、本机保持解锁记录（`device-unlock`）与同步游标条目（`item:*`），
   * 保留独立存储的本地完整性标记（`incomplete:*`）。
   */
  static async clearSessionAndItems(): Promise<void> {
    await this.deleteMatchingRecords(
      (record) => isAccountRecord(record) || isItemRecord(record) || record.key === 'device-unlock',
    );
  }

  static async clearAll(): Promise<void> {
    const db = await getDB();
    await db.clear('cloud-sync-meta');
  }
}
