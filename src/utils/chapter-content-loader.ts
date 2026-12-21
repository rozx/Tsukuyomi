import { normalizeChapterLanguages } from 'src/services/localization/normalize';
/**
 * 章节内容加载器 — 叶子模块，直接读 IndexedDB 的 `chapter-contents` store，
 * 自带 LRU 内存缓存。
 *
 * 存在的原因：chapter-content-service 过去既做"写 + 副作用编排"又做"读 + 缓存"，
 * 被 chapter-embedding-service / full-text-index-service / novel-utils 等多方
 * import 形成循环依赖。把只读 + 缓存路径抽到本叶子模块后，读侧消费者不再
 * import chapter-content-service，环断开。
 *
 * 缓存由本模块独占管理；chapter-content-service 的写入路径通过本模块导出
 * 的 `setCacheEntry` / `deleteCacheEntry` / `clearCache` 保持缓存一致。
 */

import { getDB, registerDbResetHook } from 'src/utils/indexed-db';
import type { Paragraph } from 'src/models/novel';

/**
 * 缓存只供读取，保存时由 LibraryPersistence 对比数据库中的正文。
 */
export interface ChapterContentCacheEntry {
  parsed: Paragraph[];
}

type CacheValue = ChapterContentCacheEntry | null;

const CACHE_MAX_SIZE = 100;
const contentCache = new Map<string, CacheValue>();

/**
 * LRU 淘汰：至少删除最旧的 20%；批量填充时直接缩回上限
 */
function evictCacheIfNeeded(): void {
  if (contentCache.size > CACHE_MAX_SIZE) {
    const entriesToDelete = Math.max(
      Math.floor(CACHE_MAX_SIZE * 0.2),
      contentCache.size - CACHE_MAX_SIZE,
    );
    const keysToDelete = Array.from(contentCache.keys()).slice(0, entriesToDelete);
    for (const key of keysToDelete) {
      contentCache.delete(key);
    }
  }
}

/**
 * 更新访问顺序（LRU 行为）：把 chapterId 对应条目移到 Map 末尾表示最近使用
 */
function touchCacheEntry(chapterId: string): void {
  if (contentCache.has(chapterId)) {
    const cached = contentCache.get(chapterId)!;
    contentCache.delete(chapterId);
    contentCache.set(chapterId, cached);
  }
}

/**
 * 加载章节内容（带缓存）。
 * 找不到返回 undefined；加载失败也返回 undefined 并缓存 null 避免重复尝试。
 */
export async function loadChapterContent(chapterId: string): Promise<Paragraph[] | undefined> {
  // 检查缓存
  if (contentCache.has(chapterId)) {
    const cached = contentCache.get(chapterId);
    touchCacheEntry(chapterId);
    if (cached === undefined) {
      contentCache.delete(chapterId);
    } else {
      return cached === null ? undefined : cached.parsed;
    }
  }

  try {
    const db = await getDB();
    const chapterContent = await db.get('chapter-contents', chapterId);
    if (!chapterContent?.content) {
      // 缓存 null 表示不存在，避免重复查询
      contentCache.set(chapterId, null);
      evictCacheIfNeeded();
      return undefined;
    }
    const parsed = normalizeChapterLanguages(JSON.parse(chapterContent.content));
    contentCache.set(chapterId, { parsed });
    evictCacheIfNeeded();
    return parsed;
  } catch (error) {
    console.error(`Failed to load chapter content for ${chapterId}:`, error);
    contentCache.set(chapterId, null);
    evictCacheIfNeeded();
    return undefined;
  }
}

/**
 * 批量加载章节内容（单事务内并行读取，分批避免一次性加载过多）。
 */
export async function loadChapterContentsBatch(
  chapterIds: string[],
): Promise<Map<string, Paragraph[] | undefined>> {
  const result = new Map<string, Paragraph[] | undefined>();
  const uncachedIds: string[] = [];

  for (const chapterId of chapterIds) {
    if (contentCache.has(chapterId)) {
      const cached = contentCache.get(chapterId);
      touchCacheEntry(chapterId);
      if (cached === undefined) {
        contentCache.delete(chapterId);
        uncachedIds.push(chapterId);
      } else {
        result.set(chapterId, cached === null ? undefined : cached.parsed);
      }
    } else {
      uncachedIds.push(chapterId);
    }
  }

  if (uncachedIds.length === 0) {
    return result;
  }

  // 一次批量读超过 20 个未缓存章节（全书进度、全书扫描等）走无缓存单事务读，避免把正在阅读的热章挤出 LRU
  if (uncachedIds.length > 20) {
    return readChapterContentsUncached(chapterIds);
  }

  try {
    const db = await getDB();
    const tx = db.transaction('chapter-contents', 'readonly');
    const store = tx.objectStore('chapter-contents');

    const batchSize = 50;
    const batches: string[][] = [];
    for (let i = 0; i < uncachedIds.length; i += batchSize) {
      batches.push(uncachedIds.slice(i, i + batchSize));
    }

    for (const batch of batches) {
      const promises = batch.map(async (chapterId) => {
        try {
          const chapterContent = await store.get(chapterId);
          if (!chapterContent?.content) {
            contentCache.set(chapterId, null);
            return { chapterId, content: undefined as Paragraph[] | undefined };
          }
          const parsed = normalizeChapterLanguages(JSON.parse(chapterContent.content));
          contentCache.set(chapterId, { parsed });
          return { chapterId, content: parsed };
        } catch (error) {
          console.error(`Failed to load chapter content for ${chapterId}:`, error);
          contentCache.set(chapterId, null);
          return { chapterId, content: undefined as Paragraph[] | undefined };
        }
      });

      const batchResults = await Promise.all(promises);
      for (const { chapterId, content } of batchResults) {
        result.set(chapterId, content);
      }
      evictCacheIfNeeded();
    }

    await tx.done;
    evictCacheIfNeeded();

    return result;
  } catch (error) {
    console.error('Failed to batch load chapter contents:', error);
    // 回退到单个加载
    for (const chapterId of uncachedIds) {
      const content = await loadChapterContent(chapterId);
      result.set(chapterId, content);
    }
    return result;
  }
}

function parseChapterContentRaw(
  chapterId: string,
  raw: string | undefined,
): Paragraph[] | undefined {
  if (!raw) return undefined;
  try {
    return normalizeChapterLanguages(JSON.parse(raw));
  } catch (error) {
    console.error(`Failed to load chapter content for ${chapterId}:`, error);
    return undefined;
  }
}

/**
 * 整本 / 整库读取（同步、备份等一次过的遍历）：单事务读出，不写入缓存。
 *
 * 缓存只有 100 条，一次读几百章会把正在阅读的章节全部挤掉；写入缓存还要为每章
 * 多做一遍规范化序列化，而这些内容用完即弃。已在缓存里的章节直接取用（写入路径
 * 保证缓存与数据库一致），不改变它们的访问顺序。读不到的章节返回 undefined。
 */
export async function readChapterContentsUncached(
  chapterIds: string[],
): Promise<Map<string, Paragraph[] | undefined>> {
  const result = new Map<string, Paragraph[] | undefined>();
  const uncachedIds: string[] = [];
  for (const chapterId of chapterIds) {
    const cached = contentCache.get(chapterId);
    if (cached) result.set(chapterId, cached.parsed);
    else uncachedIds.push(chapterId);
  }
  if (uncachedIds.length === 0) return result;

  const db = await getDB();
  try {
    const tx = db.transaction('chapter-contents', 'readonly');
    // 每章在自己的读取回调里解析：几百上千章不会攒成一整段不让出主线程的解析
    const contents = await Promise.all(
      uncachedIds.map((chapterId) =>
        tx.store
          .get(chapterId)
          .then((record) => parseChapterContentRaw(chapterId, record?.content)),
      ),
    );
    await tx.done;
    uncachedIds.forEach((chapterId, index) => result.set(chapterId, contents[index]));
  } catch (error) {
    console.error('Failed to batch load chapter contents:', error);
    for (const chapterId of uncachedIds) {
      const record = await db.get('chapter-contents', chapterId).catch(() => undefined);
      result.set(chapterId, parseChapterContentRaw(chapterId, record?.content));
    }
  }
  return result;
}

/**
 * 查看缓存条目，不改变 LRU 顺序。
 */
export function peekCacheEntry(chapterId: string): CacheValue | undefined {
  return contentCache.get(chapterId);
}

async function verifyChapterIdsReadable(
  chapterIds: readonly string[],
  existing: Set<string>,
): Promise<void> {
  const db = await getDB();
  try {
    const tx = db.transaction('chapter-contents', 'readonly');
    const readableFlags = await Promise.all(
      chapterIds.map((chapterId) =>
        tx.store
          .get(chapterId)
          .then((record) => parseChapterContentRaw(chapterId, record?.content) !== undefined),
      ),
    );
    await tx.done;
    for (let i = 0; i < chapterIds.length; i++) {
      if (readableFlags[i]) existing.add(chapterIds[i]!);
    }
  } catch (error) {
    console.error('Failed to verify chapter contents readability:', error);
    for (const chapterId of chapterIds) {
      const record = await db.get('chapter-contents', chapterId).catch(() => undefined);
      if (parseChapterContentRaw(chapterId, record?.content) !== undefined) {
        existing.add(chapterId);
      }
    }
  }
}

async function scanAllReadableChapterIds(existing: Set<string>): Promise<void> {
  const db = await getDB();
  const tx = db.transaction('chapter-contents', 'readonly');
  let cursor = await tx.store.openCursor();
  while (cursor) {
    const id = String(cursor.key);
    const cached = contentCache.get(id);
    if (cached !== undefined) {
      if (cached !== null) existing.add(id);
    } else if (parseChapterContentRaw(id, cursor.value?.content) !== undefined) {
      existing.add(id);
    }
    cursor = await cursor.continue();
  }
  await tx.done;
}

/**
 * 单事务检查章节正文记录是否存在且可正常解析（不写入 LRU 缓存，校验后立即丢弃解析对象以避免大书库常驻内存）。
 * 若记录缺失、content 为空或 JSON/结构损坏，均不计入返回集合。
 */
export async function getExistingChapterContentIds(
  chapterIds?: readonly string[],
): Promise<Set<string>> {
  const existing = new Set<string>();
  if (chapterIds && chapterIds.length === 0) return existing;

  if (!chapterIds) {
    await scanAllReadableChapterIds(existing);
    return existing;
  }

  const missingFromCache: string[] = [];
  const seen = new Set<string>();
  for (const id of chapterIds) {
    if (seen.has(id)) continue;
    seen.add(id);
    const cached = contentCache.get(id);
    if (cached) {
      existing.add(id);
    } else if (cached === undefined) {
      missingFromCache.push(id);
    }
    // cached === null 表示已知不存在或不可读，跳过 DB 查询
  }
  if (missingFromCache.length === 0) return existing;

  await verifyChapterIdsReadable(missingFromCache, existing);
  return existing;
}

/**
 * 写入缓存（由 chapter-content-service 的写路径调用以保持一致）
 */
export function setCacheEntry(chapterId: string, content: Paragraph[]): void {
  contentCache.set(chapterId, { parsed: normalizeChapterLanguages(content) });
  evictCacheIfNeeded();
}

/**
 * 写入"此章节不存在"标记（避免重复查询）
 */
export function setCacheMiss(chapterId: string): void {
  contentCache.set(chapterId, null);
  evictCacheIfNeeded();
}

/**
 * 删除指定章节缓存
 */
export function deleteCacheEntry(chapterId: string): void {
  contentCache.delete(chapterId);
}

/**
 * 清空所有缓存
 */
export function clearCache(): void {
  contentCache.clear();
}

registerDbResetHook(clearCache);
