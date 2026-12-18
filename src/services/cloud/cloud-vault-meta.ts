import { getDB } from 'src/utils/indexed-db';
import {
  cloudMetaItemStoreKey,
  type CloudSyncPersistedAccount,
  type CloudVaultItemSyncState,
} from 'src/models/cloud-sync';

const ACCOUNT_KEY = 'account';
const ITEM_KEY_PREFIX = 'item:';

function isAccountRecord(
  record: CloudSyncPersistedAccount | CloudVaultItemSyncState,
): record is CloudSyncPersistedAccount {
  return record.key === ACCOUNT_KEY;
}

function isItemRecord(
  record: CloudSyncPersistedAccount | CloudVaultItemSyncState,
): record is CloudVaultItemSyncState {
  return record.key.startsWith(ITEM_KEY_PREFIX);
}

function toPlainRecord<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

/**
 * 管理 IndexedDB `cloud-sync-meta` 仓库中的非敏感云同步状态：
 * - 账号连接配置与加密信封（不含明文主密码或解包后的 vaultKey）
 * - 单条目云端版本、seq、etag、脏状态与按需拉取标记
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
  }

  static async markItemDeletedLocally(params: {
    vaultKey: string;
    kind: CloudVaultItemSyncState['kind'];
    bookId: string | null;
    itemId: string;
  }): Promise<void> {
    const existing = await this.getItem(params.vaultKey);
    // 未登录云同步且本地无该条目同步记录时，不写入无意义墓碑
    if (!existing) {
      const account = await this.loadAccount();
      if (!account) return;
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

  static async clearAll(): Promise<void> {
    const db = await getDB();
    await db.clear('cloud-sync-meta');
  }
}
