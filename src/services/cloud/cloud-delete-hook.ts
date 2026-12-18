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
