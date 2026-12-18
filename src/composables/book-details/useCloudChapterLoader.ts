import { watch, type Ref } from 'vue';
import type { Chapter } from 'src/models/novel';
import { loadChapterWithContent } from 'src/services/agent-base/library/book-access';
import { useCloudSyncStore } from 'src/stores/cloud-sync';

/**
 * 同步判断云端密文库当前是否已解锁（用于热路径避免不必要的微任务延迟）。
 */
export function isCloudSyncUnlocked(): boolean {
  return useCloudSyncStore().isUnlocked;
}

/**
 * 判断该章节是否存在待从云端按需拉取的新版本（忽略内存中已有旧正文）。
 */
export async function shouldReloadChapterFromCloud(
  bookId: string | undefined,
  chapter: Chapter,
): Promise<boolean> {
  if (!bookId || !isCloudSyncUnlocked()) return false;
  return useCloudSyncStore().isChapterRemotePending(bookId, chapter.id);
}

/**
 * Cloud-Backed Local-First 章节加载入口：
 * - 若云同步已解锁且本地正文缺失或已被增量游标标记 `remoteNeedsFetch`，优先按需从云端拉取并写入本地热缓存；
 * - 若离线或远端暂不可达，优雅降级读取本地 IndexedDB 缓存，保证离线阅读可用。
 */
export async function loadChapterWithCloudSync(
  bookId: string | undefined,
  chapter: Chapter,
): Promise<Chapter> {
  const cloudStore = useCloudSyncStore();
  if (cloudStore.isUnlocked && bookId) {
    const needsCloud =
      chapter.content === undefined ||
      (await cloudStore.isChapterRemotePending(bookId, chapter.id));
    if (needsCloud) {
      try {
        const paragraphs = await cloudStore.fetchChapterOnDemand(bookId, chapter.id);
        if (paragraphs !== undefined) {
          return {
            ...chapter,
            content: paragraphs,
            contentLoaded: true,
          };
        }
      } catch (err) {
        console.warn('[cloud-sync] 按需拉取章节失败，降级使用本地缓存:', err);
      }
    }
  }
  return loadChapterWithContent(chapter);
}

/**
 * 监听云端同步触发的章节失效信号：当用户当前打开的章节在云端有新版本且未处于原文编辑态时自动重新按需加载。
 */
export function useCloudChapterInvalidationWatcher(options: {
  bookId: Ref<string>;
  selectedChapter: Ref<Chapter | null>;
  isEditingOriginalText: Ref<boolean>;
  reloadChapter: (chapter: Chapter) => Promise<void>;
}): void {
  const cloudStore = useCloudSyncStore();
  watch(
    () => cloudStore.chapterInvalidationTick,
    async () => {
      if (options.isEditingOriginalText.value) return;
      const chapter = options.selectedChapter.value;
      if (!chapter) return;
      if (await shouldReloadChapterFromCloud(options.bookId.value, chapter)) {
        await options.reloadChapter(chapter);
      }
    },
  );
}

/**
 * 书籍打开 / 记忆首次读取前的云端历史记忆预热入口：
 * - 若云端密文库未解锁，立即返回 0（零额外网络/存储开销）；
 * - 离线或云端暂不可达时优雅降级返回 0，继续使用本地 IndexedDB 记忆。
 */
export async function preloadBookMemoriesFromCloud(bookId: string | undefined): Promise<number> {
  if (!bookId) return 0;
  const cloudStore = useCloudSyncStore();
  if (!cloudStore.isUnlocked) return 0;
  return cloudStore.ensureBookMemoriesHydrated(bookId);
}

/**
 * 监听书籍切换、云同步解锁与 bootstrap 完成事件，在书籍打开流程自动预热该书历史记忆。
 */
export function useCloudBookMemoryPreloader(options: {
  bookId: Ref<string>;
  onHydrated?: () => void;
}): void {
  const cloudStore = useCloudSyncStore();
  watch(
    [options.bookId, () => cloudStore.isUnlocked, () => cloudStore.memoryBootstrapTick],
    async ([currentBookId, unlocked]) => {
      if (!currentBookId || !unlocked) return;
      const count = await cloudStore.ensureBookMemoriesHydrated(currentBookId);
      if (count > 0 && options.bookId.value === currentBookId) {
        options.onHydrated?.();
      }
    },
    { immediate: true },
  );
}
