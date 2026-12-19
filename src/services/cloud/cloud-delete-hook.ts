import { cloudBookKey } from 'src/models/cloud-sync';
import { CloudVaultMetaService } from './cloud-vault-meta';

type RemoteBookDeleteHandler = (bookId: string) => Promise<void>;

let remoteBookDeleteHandler: RemoteBookDeleteHandler | null = null;

/**
 * 由 `useCloudSyncStore` 注册远端删书回调，避免 `stores/books.ts` 与 `stores/cloud-sync.ts` 循环依赖。
 */
export function registerCloudBookDeleteHook(handler: RemoteBookDeleteHandler | null): void {
  remoteBookDeleteHandler = handler;
}

/**
 * 本地删除书籍后调用：先持久化 `deletedLocally` 墓碑（离线/未解锁也不丢失），
 * 若云端密文库已解锁则立即尝试级联删云（失败时保留墓碑，待下次同步补推）。
 */
export async function notifyCloudLocalBookDeleted(bookId: string): Promise<void> {
  try {
    await CloudVaultMetaService.markItemDeletedLocally({
      vaultKey: cloudBookKey(bookId),
      kind: 'book',
      bookId,
      itemId: bookId,
    });
  } catch {
    // 写入云端墓碑失败不应阻塞本地删书
    return;
  }

  if (!remoteBookDeleteHandler) return;
  try {
    await remoteBookDeleteHandler(bookId);
  } catch {
    // 离线或 507/网络错误时保留 deletedLocally 墓碑，下次同步自动补删
  }
}

/**
 * 撤销删书恢复本地书籍后调用：清除待删墓碑并登记本地重建意图，
 * 同时保留 `confirmedDeleteSeq` 与版本号，避免下次增量同步回放本设备旧删除事件时再次误删。
 */
export async function notifyCloudLocalBookRestored(bookId: string): Promise<void> {
  try {
    const bookKey = cloudBookKey(bookId);
    const existing = await CloudVaultMetaService.getItem(bookKey);
    if (!existing) return;
    const { localHash: _lh, ...rest } = existing;
    await CloudVaultMetaService.putItems([
      {
        ...rest,
        dirty: true,
        deletedLocally: false,
        recreatedLocally: true,
        remoteNeedsFetch: false,
        updatedAt: Date.now(),
      },
    ]);
  } catch {
    // 记录恢复状态失败不应阻塞本地撤销恢复
  }
}
