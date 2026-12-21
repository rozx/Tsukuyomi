import type { Novel } from 'src/models/novel';
import { ChapterContentService } from 'src/services/chapter-content-service';
import { useCloudSyncStore, type EnsureCloudExportOptions } from 'src/stores/cloud-sync';

export interface CloudSnapshotHydrationResult {
  hydratedChapterIds: Set<string>;
  hydratedMemoryBookIds: Set<string>;
}

/**
 * 在导出完整备份或构建 Gist 上传快照前，补齐云端尚未缓存或已失效的章节正文与历史记忆。
 * 返回本次从云端拉取/合并过的章节 ID 与预热过记忆的书籍 ID 集合，供调用方剥离旧内联正文引用并刷新本地检查点。
 */
export async function ensureCloudDataHydratedForSnapshot(
  books: Novel[],
  options?: EnsureCloudExportOptions,
): Promise<CloudSnapshotHydrationResult> {
  const empty: CloudSnapshotHydrationResult = {
    hydratedChapterIds: new Set(),
    hydratedMemoryBookIds: new Set(),
  };
  if (books.length === 0) return empty;
  let cloudStore: ReturnType<typeof useCloudSyncStore>;
  try {
    cloudStore = useCloudSyncStore();
  } catch {
    return empty;
  }
  return cloudStore.ensureFullLocalDataForExport(books, options);
}

/**
 * 浅拷贝书籍数组并剥离指定章节的旧内联 `content` / `contentLoaded`，
 * 确保随后调用 `ChapterContentService.loadAllChapterContentsForNovels()` 会从已提交存储读出最新正文。
 */
export function stripChapterContentByIds(books: Novel[], chapterIds: ReadonlySet<string>): Novel[] {
  if (chapterIds.size === 0) return books;
  return books.map((book) => {
    if (!book.volumes) return book;
    let bookChanged = false;
    const nextVolumes = book.volumes.map((vol) => {
      if (!vol.chapters) return vol;
      let volChanged = false;
      const nextChapters = vol.chapters.map((ch) => {
        if (!chapterIds.has(ch.id) || (ch.content === undefined && !ch.contentLoaded)) {
          return ch;
        }
        volChanged = true;
        const { content: _c, contentLoaded: _cl, ...rest } = ch;
        return rest;
      });
      if (!volChanged) return vol;
      bookChanged = true;
      return { ...vol, chapters: nextChapters };
    });
    return bookChanged ? { ...book, volumes: nextVolumes } : book;
  });
}

/**
 * 补齐云端数据后从已提交存储构建含全部章节正文的书籍快照（导出与 Gist 同步共用）。
 */
export async function loadHydratedNovelsForSnapshot(
  books: Novel[],
  options?: EnsureCloudExportOptions,
): Promise<Novel[]> {
  const { hydratedChapterIds } = await ensureCloudDataHydratedForSnapshot(books, options);
  const booksForLoad = stripChapterContentByIds(books, hydratedChapterIds);
  return ChapterContentService.loadAllChapterContentsForNovels(booksForLoad);
}

/**
 * 单本书版本的快照补齐与正文加载（单书 JSON 导出等场景复用）。
 */
export async function loadHydratedNovelForSnapshot(
  novel: Novel,
  options?: EnsureCloudExportOptions,
): Promise<Novel> {
  return (await loadHydratedNovelsForSnapshot([novel], options))[0]!;
}
