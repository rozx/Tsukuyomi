import type { Paragraph } from 'src/models/novel';

export interface CloudChapterLoaderHook {
  isChapterRemotePending(bookId: string, chapterId: string): Promise<boolean>;
  fetchChapterOnDemand(bookId: string, chapterId: string): Promise<Paragraph[] | undefined>;
}

let cloudChapterLoaderHook: CloudChapterLoaderHook | null = null;

/**
 * 由 `useCloudSyncStore` 在密文库解锁时注册章节按需拉取回调、锁定时注销。
 * 独立叶子模块（无运行时依赖），避免高扇入的 `agent-base/library/book-access` 引入整棵云同步依赖树。
 */
export function registerCloudChapterLoaderHook(hook: CloudChapterLoaderHook | null): void {
  cloudChapterLoaderHook = hook;
}

export function getCloudChapterLoaderHook(): CloudChapterLoaderHook | null {
  return cloudChapterLoaderHook;
}
