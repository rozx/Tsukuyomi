import { withMemoryWrite } from 'src/services/memory-persistence';
/**
 * Memory embedding 查询/写入叶子工具 — 直接读写 IndexedDB 的 `memories` 表，
 * 供 embedding-queue 等不能 import `MemoryService`（会形成循环依赖）的模块使用。
 *
 * 关注点：只做 DB 层面的 get/put。LRU 缓存同步与 'embedding-updated' 事件派发
 * 走 `services/memory-cache` 这个中性叶子，由调用方（MemoryService 和 EmbeddingQueue）
 * 自行组合：先 `updateMemoryEmbeddingInDB` 再 `syncMemoryEmbeddingCaches + dispatchMemoryChanged`。
 * 这样两个子系统都只依赖叶子，彼此之间没有反向依赖，循环依赖得以避免。
 */

import { getDB } from 'src/utils/indexed-db';
import type { Memory } from 'src/models/memory';
import { MODEL_VERSION } from 'src/services/embedding-service';
import {
  LOCAL_EMBEDDING_SEGMENT_TARGET_CHARS,
  splitTextForEmbedding,
} from 'src/utils/embedding-text-segments';

/**
 * 构造记忆用于向量化的分段文本（单一事实源，供 EmbeddingQueue 与 isMemoryEmbeddingStale 共用）：
 * 摘要独立作为首段，正文按短段切分后去重掉与摘要完全相同的段。
 */
export function buildMemorySegments(memory: {
  summary?: string | undefined;
  content?: string | undefined;
}): string[] {
  const summary = (memory.summary ?? '').trim();
  const content = (memory.content ?? '').trim();
  const contentSegments = content ? splitTextForEmbedding(content) : [];
  if (!summary) return contentSegments;
  return [summary, ...contentSegments.filter((segment) => segment !== summary)];
}

/** Memory 专用分段布局版本。布局变化时触发重新生成，不影响章节向量。 */
export const MEMORY_EMBEDDING_VERSION = `${MODEL_VERSION}@ms2`;

/**
 * Memory 存储结构（IndexedDB）
 */
interface MemoryStorage {
  id: string;
  bookId: string;
  content: string;
  summary: string;
  createdAt: number;
  updatedAt?: number;
  lastAccessedAt: number;
  embeddings?: number[][];
  embeddingModel?: string;
}

/**
 * 把 IndexedDB 里的 MemoryStorage 转成对外 Memory，保留可选的 embeddings 字段。
 * 叶子 DB 工具与 MemoryService 的读路径共用（MemoryService 直接 re-export 这个函数）。
 */
export function storageToMemory(storage: MemoryStorage): Memory {
  const result: Memory = {
    id: storage.id,
    bookId: storage.bookId,
    content: storage.content,
    summary: storage.summary,
    createdAt: storage.createdAt,
    ...(storage.updatedAt !== undefined ? { updatedAt: storage.updatedAt } : {}),
    lastAccessedAt: storage.lastAccessedAt,
  };
  if (storage.embeddings !== undefined) result.embeddings = storage.embeddings;
  if (storage.embeddingModel !== undefined) result.embeddingModel = storage.embeddingModel;
  return result;
}

/**
 * 单一事实源 — 判定一条 memory 是否需要(重新)嵌入。
 * 集中在叶子模块避免"比对逻辑在各处独立漂移"。
 */
export function isMemoryEmbeddingStale(memory: {
  embeddings?: number[][] | undefined;
  embeddingModel?: string | undefined;
  summary?: string | undefined;
  content?: string | undefined;
}): boolean {
  const segmentEmbeddingCount =
    memory.embeddings?.filter((embedding) => embedding.length > 0).length ?? 0;
  if (segmentEmbeddingCount === 0) return true;
  if (memory.embeddingModel !== MEMORY_EMBEDDING_VERSION) return true;
  const sourceLength = [memory.summary, memory.content]
    .map((text) => text?.trim() ?? '')
    .filter(Boolean)
    .join('\n').length;
  if (
    sourceLength > LOCAL_EMBEDDING_SEGMENT_TARGET_CHARS &&
    segmentEmbeddingCount < 2 &&
    buildMemorySegments(memory).length >= 2
  ) {
    return true;
  }
  return false;
}

export type MemoryEmbeddingStatus = 'ready' | 'pending' | 'stale';

/**
 * UI 与批处理共用的 Memory 向量状态。只认多向量字段；旧单向量会被视为缺失。
 */
export function getMemoryEmbeddingStatus(
  memory:
    | {
        embeddings?: number[][] | undefined;
        embeddingModel?: string | undefined;
        summary?: string | undefined;
        content?: string | undefined;
      }
    | null
    | undefined,
): MemoryEmbeddingStatus {
  if (!memory?.embeddings?.some((embedding) => embedding.length > 0)) return 'pending';
  return isMemoryEmbeddingStale(memory) ? 'stale' : 'ready';
}

/**
 * 按 ID 读取单条 Memory（无副作用：不更新 lastAccessedAt，不触发任何事件）。
 */
export async function getMemoryByIdFromDB(memoryId: string): Promise<Memory | null> {
  if (!memoryId) return null;
  try {
    const db = await getDB();
    const storage = (await db.get('memories', memoryId)) as MemoryStorage | undefined;
    if (!storage) return null;
    return storageToMemory(storage);
  } catch (error) {
    console.warn(`[memory-embedding-lookup] getMemoryByIdFromDB 失败 (${memoryId}):`, error);
    return null;
  }
}

/**
 * 读取某本书的全部 Memory（无缓存、无事件）。调用方若需缓存，应在自己层面处理。
 */
export async function getAllBookMemoriesFromDB(bookId: string): Promise<Memory[]> {
  if (!bookId) return [];
  try {
    const db = await getDB();
    const index = db.transaction('memories', 'readonly').store.index('by-bookId');
    const rows = (await index.getAll(bookId)) as MemoryStorage[];
    return rows.map(storageToMemory);
  } catch (error) {
    console.warn('[memory-embedding-lookup] getAllBookMemoriesFromDB 失败:', bookId, error);
    return [];
  }
}

/**
 * 只写入 embeddings 字段（不更新 lastAccessedAt，不影响同步 dirty flag）。
 * 不同步 MemoryService 缓存、不派发事件 —— 见文件头注释。
 *
 * 错误处理：失败时抛出（配额、事务中止等），不吞掉。调用方（MemoryService.updateMemoryEmbeddingOnly
 * 与 EmbeddingQueue.processMemoryBatch）各自 try/catch 决定是否跳过缓存同步 / 事件派发。
 * 早期在此吞错会导致 IDB 写失败但缓存标记"已嵌入"，UI 读到假阳性。
 */
export async function updateMemoryEmbeddingInDB(
  memoryId: string,
  embeddings: number[][],
  embeddingModel: string,
  expectedText?: { content: string; summary: string },
): Promise<boolean> {
  if (!memoryId) throw new Error('Memory ID 不能为空');
  if (!embeddings.length || embeddings.some((item) => item.length === 0)) {
    throw new Error('embeddings 不能为空');
  }
  if (!embeddingModel) throw new Error('embeddingModel 不能为空');

  return withMemoryWrite(async (store) => {
    const existing = await store.get(memoryId);
    if (!existing) return false;
    // 与读取→写入在同一事务内比对：推理期间正文 / 摘要被同步或用户改写时，旧向量不能落盘
    if (
      expectedText &&
      (existing.content !== expectedText.content || existing.summary !== expectedText.summary)
    ) {
      return false;
    }
    const { embedding: _legacyEmbedding, ...cleanExisting } = existing as MemoryStorage & {
      embedding?: number[];
    };
    await store.put({ ...cleanExisting, embeddings, embeddingModel });
    return true;
  });
}

/**
 * 写入后读回记录所属 bookId（供写路径同步缓存用）。记录已删时返回 null。
 */
export async function lookupMemoryBookId(memoryId: string): Promise<string | null> {
  const db = await getDB();
  const existing = (await db.get('memories', memoryId)) as MemoryStorage | undefined;
  return existing ? existing.bookId : null;
}
