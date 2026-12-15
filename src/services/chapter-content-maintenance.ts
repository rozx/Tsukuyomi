import { getDB } from 'src/utils/indexed-db';
import { deleteCacheEntry, peekCacheEntry, setCacheEntry } from 'src/utils/chapter-content-loader';
import type { Paragraph } from 'src/models/novel';

/**
 * 一次维护不超过这么多章时，把它们的当前正文填进缓存：保存、导入几章之后多半马上要读。
 * 更多时（整本替换、整库恢复、回滚）只刷新原本就在缓存里的章节——缓存只留 100 章，逐章
 * 填进去的大多立刻被后面的挤掉，还会把正在读的章节挤出去，白白把整本书读出来解析几遍。
 */
const CACHE_FILL_MAX_CHAPTERS = 20;

/**
 * 按当前数据库更新这些章节的缓存，返回仍有正文与已经没有正文的章节。
 * 不刷新缓存的章节只确认记录在不在，不读出正文。
 */
async function refreshChapterCache(
  bookId: string,
  ids: string[],
): Promise<{ presentIds: string[]; removedIds: string[] }> {
  const refresh = new Set(
    ids.length <= CACHE_FILL_MAX_CHAPTERS
      ? ids
      : ids.filter((id) => peekCacheEntry(id) !== undefined),
  );
  for (const id of ids) deleteCacheEntry(id);
  const db = await getDB();
  const tx = db.transaction(['books', 'chapter-contents'], 'readonly');
  const contents = tx.objectStore('chapter-contents');
  const [book, records, storedKeys] = await Promise.all([
    tx.objectStore('books').get(bookId),
    Promise.all(ids.map(async (id) => (refresh.has(id) ? contents.get(id) : undefined))),
    Promise.all(ids.map(async (id) => (refresh.has(id) ? undefined : contents.getKey(id)))),
  ]);
  await tx.done;

  const embedded = new Map(
    (book?.volumes ?? []).flatMap((volume) =>
      (volume.chapters ?? [])
        .filter((chapter) => chapter.content !== undefined)
        .map((chapter) => [chapter.id, chapter.content] as const),
    ),
  );
  const presentIds: string[] = [];
  const removedIds: string[] = [];
  for (let i = 0; i < ids.length; i++) {
    const id = ids[i]!;
    if (!refresh.has(id)) {
      (storedKeys[i] !== undefined || embedded.has(id) ? presentIds : removedIds).push(id);
      continue;
    }
    const serialized = records[i]?.content ?? JSON.stringify(embedded.get(id));
    if (serialized !== undefined) {
      setCacheEntry(id, JSON.parse(serialized) as Paragraph[]);
      presentIds.push(id);
    } else {
      removedIds.push(id);
    }
  }
  return { presentIds, removedIds };
}

interface MaintainChapterContentOptions {
  /** 本次章节写入提交后的书籍修改序号；仅当明确提供时才尝试全文索引原地修补 */
  commitRevision?: number;
}

/** 提交后按当前数据库重建派生数据；重复执行不会把旧正文放回缓存。 */
export async function maintainChapterContent(
  bookId: string,
  chapterIds: string[],
  options?: MaintainChapterContentOptions,
): Promise<void> {
  const { presentIds, removedIds } = await refreshChapterCache(bookId, [...new Set(chapterIds)]);
  const [
    { markChapterDirty, cancelChapterDirty },
    { EmbeddingQueue },
    { ChapterEmbeddingService },
    { FullTextIndexService },
  ] = await Promise.all([
    import('src/utils/chapter-embedding-debouncer'),
    import('src/services/embedding-queue'),
    import('src/services/chapter-embedding-service'),
    import('src/services/full-text-index-service'),
  ]);

  try {
    if (presentIds.length > 0) {
      const statuses = await ChapterEmbeddingService.reconcileChaptersForBook(bookId, presentIds, {
        deleteStale: true,
      });
      for (const id of presentIds) {
        const status = statuses.get(id);
        if (status === 'needs-embed') {
          markChapterDirty(id);
        } else {
          cancelChapterDirty(id);
          if (status === 'empty') {
            EmbeddingQueue.cancelChapter(id);
          }
        }
      }
    }
    for (const id of removedIds) {
      cancelChapterDirty(id);
      EmbeddingQueue.cancelChapter(id);
      await ChapterEmbeddingService.deleteChunksForChapter(id);
    }
  } finally {
    if (
      options?.commitRevision !== undefined &&
      removedIds.length === 0 &&
      presentIds.length > 0 &&
      presentIds.length <= CACHE_FILL_MAX_CHAPTERS
    ) {
      await FullTextIndexService.patchChapters(bookId, presentIds, {
        commitRevision: options.commitRevision,
      });
    } else {
      await FullTextIndexService.invalidateIndex(bookId);
    }
  }
}

/** 普通保存的派生维护失败不改变已提交结果；导入直接调用上面的可重试入口。 */
export async function maintainLibraryChanges(
  changes: Map<string, string[]>,
  commitRevisions?: ReadonlyMap<string, number>,
): Promise<void> {
  for (const [bookId, ids] of changes) {
    try {
      const commitRevision = commitRevisions?.get(bookId);
      await maintainChapterContent(
        bookId,
        ids,
        commitRevision !== undefined ? { commitRevision } : undefined,
      );
    } catch (error) {
      console.warn('书籍已保存，但派生数据维护失败:', bookId, error);
    }
  }
}
