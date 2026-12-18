import type { AppLocale } from 'src/models/locale';
import { LocalizedError } from 'src/utils/localized-error';
import type { IDBPIndex } from 'idb';
import type { TsukuyomiDB } from 'src/utils/indexed-db';
import { withMemoryWrite } from './memory-persistence';
import type { MemoryWriteStore } from './memory-persistence';
import { getDB } from 'src/utils/indexed-db';
import { generateShortId } from 'src/utils/id-generator';
import type { Memory } from 'src/models/memory';
import { memoryModifiedAt } from 'src/utils/memory-timestamps';
import { rerankPassages } from './local-reranker';
import type { ScoredMemory } from 'src/services/memory-scoring';
import { splitTextForEmbedding } from 'src/utils/embedding-text-segments';
import { isLocalEmbeddingEffectivelyEnabled } from 'src/utils/local-embedding';
import { cloudMemoryKey } from 'src/models/cloud-sync';
import { CloudVaultMetaService } from 'src/services/cloud/cloud-vault-meta';

type MemoryStore = MemoryWriteStore;
type MemoryBookIdIndex = IDBPIndex<
  TsukuyomiDB,
  ['memories', 'book-revisions'],
  'memories',
  'by-bookId',
  'readwrite'
>;
import { useSettingsStore } from 'src/stores/settings';
import { EmbeddingQueue } from 'src/services/embedding-queue';
// isMemoryEmbeddingStale 的真实定义已下沉到 `utils/memory-embedding-lookup`
// 叶子模块（为了让 embedding-queue 不必 import MemoryService）。本文件从
// 叶子重新导出，保持既有消费者（MemoryCard / MemoryPanel / Dialog 等）的
// import 路径稳定。
export {
  getMemoryEmbeddingStatus,
  isMemoryEmbeddingStale,
} from 'src/utils/memory-embedding-lookup';
import {
  storageToMemory as storageToMemoryWithEmbedding,
  updateMemoryEmbeddingInDB,
  lookupMemoryBookId,
  MEMORY_EMBEDDING_VERSION,
} from 'src/utils/memory-embedding-lookup';
import {
  MEMORY_CACHE_MAX_SIZE,
  BOOK_MEMORY_CACHE_TTL_MS,
  memoryCache,
  bookMemoryCache,
  buildMemoryCacheKey,
  dispatchMemoryChanged,
  syncMemoryEmbeddingCaches,
  addMemoryChangeListener,
  trimMemoryCacheIfOverflow,
  type MemoryChangedDetail,
} from 'src/services/memory-cache';

const MAX_MEMORIES_PER_BOOK = 500;

async function prepareMemoryQuery(bookId: string, queryText: string, language?: AppLocale) {
  let chunkEmbeddings: Float32Array[] = [];
  let expectedModelVersion: string | undefined;
  try {
    const { EmbeddingService } = await import('src/services/embedding-service');
    if (
      isLocalEmbeddingEffectivelyEnabled(useSettingsStore().settings.enableLocalEmbedding) &&
      EmbeddingService.isReady()
    ) {
      const querySegments = splitTextForEmbedding(queryText, {
        targetChars: 800,
        maxSegments: 4,
      });
      const vectors = await EmbeddingService.embedBatch(querySegments, 'query');
      chunkEmbeddings = vectors.filter((vector): vector is Float32Array => vector !== null);
      if (chunkEmbeddings.length > 0) expectedModelVersion = MEMORY_EMBEDDING_VERSION;
    }
  } catch {
    // 语义搜索不可用时静默降级
  }

  let expandedQuery = queryText;
  try {
    const [{ loadBookMetaFromDB }, { buildBookAliasIndex, expandQueryWithAliases }] =
      await Promise.all([
        import('src/utils/chapter-book-lookup'),
        import('src/services/chapter-embedding-service'),
      ]);
    const book = await loadBookMetaFromDB(bookId);
    expandedQuery = expandQueryWithAliases(
      queryText,
      buildBookAliasIndex(book, language ?? book?.targetLanguage ?? 'zh-CN'),
    );
  } catch {
    // 元数据不可用时保留原始 query
  }

  return { chunkEmbeddings, expectedModelVersion, expandedQuery };
}

async function rerankMemorySearch(queryText: string, pool: SearchHit[]) {
  // 只重排主动搜索的前四条。自动注入继续走 selectByBudget，不经过交叉编码器。
  if (pool.length < 2 || pool[0]?.breakdown.matchedPhrase === queryText) return;
  const head = pool.slice(0, 4);
  const scores = await rerankPassages(
    queryText,
    head.map(({ memory, breakdown }) => ({
      score: breakdown.total,
      text: memory.summary.slice(0, 100) + '\n' + memory.content.slice(0, 240),
    })),
  );
  if (scores) {
    head.forEach((hit, i) => {
      hit.rerankScore = scores[i]!;
    });
    pool.sort(
      (a, b) => (b.rerankScore ?? b.breakdown.total) - (a.rerankScore ?? a.breakdown.total),
    );
  }
}

/** createMemoryWithId 的可选时间戳参数 */
type MemoryTimestamps =
  { createdAt?: number; lastAccessedAt?: number; updatedAt?: number } | undefined;

/**
 * createMemoryWithId 更新分支：把传入时间戳与既有记录合并。
 * createdAt 取较早，lastAccessedAt 取较晚；未提供则保留既有值。
 */
function mergeTimestampsForUpdate(
  existing: { createdAt: number; lastAccessedAt: number },
  timestamps: MemoryTimestamps,
): { createdAt: number; lastAccessedAt: number } {
  return {
    createdAt:
      typeof timestamps?.createdAt === 'number'
        ? Math.min(existing.createdAt, timestamps.createdAt)
        : existing.createdAt,
    lastAccessedAt:
      typeof timestamps?.lastAccessedAt === 'number'
        ? Math.max(existing.lastAccessedAt, timestamps.lastAccessedAt)
        : existing.lastAccessedAt,
  };
}

/**
 * createMemoryWithId 新建分支：根据传入时间戳计算 createdAt / lastAccessedAt。
 * 未提供 createdAt 时使用 now；lastAccessedAt 不得早于 createdAt。
 */
function buildNewMemoryTimestamps(
  timestamps: MemoryTimestamps,
  now: number,
): { createdAt: number; lastAccessedAt: number } {
  const createdAt = typeof timestamps?.createdAt === 'number' ? timestamps.createdAt : now;
  const lastAccessedAt =
    typeof timestamps?.lastAccessedAt === 'number' ? timestamps.lastAccessedAt : createdAt;
  return { createdAt, lastAccessedAt: Math.max(lastAccessedAt, createdAt) };
}

/**
 * Memory 存储结构（用于 IndexedDB）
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

/** 主动搜索另存排序分，保留注入打分明细的 total = max(semantic, keyword) 约定。 */
interface SearchHit extends ScoredMemory {
  rerankScore?: number;
}

/** createMemoryWithId / createMemoriesWithIds 的一条输入 */
export interface MemoryWithIdInput {
  bookId: string;
  id: string;
  content: string;
  summary: string;
  timestamps?: MemoryTimestamps;
}

/** 事务里写下一条带固定 ID 的 Memory 后，留给提交后收尾用的结果 */
interface WrittenMemoryWithId {
  existing: MemoryStorage | undefined;
  memory: MemoryStorage;
  evictedId: string | undefined;
}

interface SyncEmbeddingDecision {
  embeddings?: number[][];
  embeddingModel?: string;
  shouldEnqueueRecompute: boolean;
}

function resolveSyncEmbeddings(
  memory: Memory,
  existing: MemoryStorage | undefined,
): SyncEmbeddingDecision {
  const incomingEmbeddings = memory.embeddings?.filter((embedding) => embedding.length > 0);
  if (incomingEmbeddings?.length) {
    const decision: SyncEmbeddingDecision = {
      embeddings: incomingEmbeddings,
      shouldEnqueueRecompute: false,
    };
    if (memory.embeddingModel !== undefined) decision.embeddingModel = memory.embeddingModel;
    return decision;
  }

  const existingEmbeddings = existing?.embeddings?.filter((embedding) => embedding.length > 0);
  if (!existing || !existingEmbeddings?.length) {
    const hasLegacyEmbedding = Boolean(
      (existing as (MemoryStorage & { embedding?: number[] }) | undefined)?.embedding?.length,
    );
    return { shouldEnqueueRecompute: hasLegacyEmbedding };
  }

  const contentChanged = existing.content !== memory.content || existing.summary !== memory.summary;
  if (contentChanged) return { shouldEnqueueRecompute: true };

  const decision: SyncEmbeddingDecision = {
    embeddings: existingEmbeddings,
    shouldEnqueueRecompute: false,
  };
  if (existing.embeddingModel !== undefined) decision.embeddingModel = existing.embeddingModel;
  return decision;
}

/**
 * Memory Service
 * 提供 Memory 的 CRUD 操作，支持 LRU 缓存和每本书最多 500 条记录的限制
 */
export class MemoryService {
  // 事件订阅 / 缓存 / 分派行为已下沉到中性 `services/memory-cache` 叶子模块，
  // 让 EmbeddingQueue 与 MemoryService 不再通过 MemoryService 互相依赖而形成循环。
  static readonly addMemoryChangeListener = addMemoryChangeListener;
  private static readonly memoryCache = memoryCache;
  private static readonly bookMemoryCache = bookMemoryCache;
  private static readonly CACHE_MAX_SIZE = MEMORY_CACHE_MAX_SIZE;
  private static readonly BOOK_CACHE_TTL_MS = BOOK_MEMORY_CACHE_TTL_MS;

  private static dispatchMemoryChanged(detail: MemoryChangedDetail) {
    dispatchMemoryChanged(detail);
  }

  /**
   * LRU 淘汰：保持 memoryCache 的上限，删除最久未使用的一批。
   */
  private static evictCacheIfNeeded(): void {
    // 删除 20% 的冷条目，避免每次写都要淘汰一次；仅在超过上限时才触发。
    if (this.memoryCache.size > this.CACHE_MAX_SIZE) {
      const target = this.CACHE_MAX_SIZE - Math.floor(this.CACHE_MAX_SIZE * 0.2);
      trimMemoryCacheIfOverflow(target);
    }
  }

  /**
   * 把命中的缓存条目挪到 Map 末尾，体现最近使用。
   */
  private static touchCache(cacheKey: string): void {
    const entry = this.memoryCache.get(cacheKey);
    if (!entry) return;
    this.memoryCache.delete(cacheKey);
    this.memoryCache.set(cacheKey, entry);
  }

  /**
   * updateMemory / deleteMemory 读路径共用的"按 ID 取并校验 ownership"流程。
   */
  private static async loadOwnedMemoryOrThrow(
    bookId: string,
    memoryId: string,
    store: Pick<MemoryWriteStore, 'get'>,
  ): Promise<MemoryStorage> {
    const memory = await store.get(memoryId);

    if (!memory) {
      throw new LocalizedError('MEMORY_NOT_FOUND', 'aiEntityFeedback.memoryMissing', {
        id: memoryId,
      });
    }

    if (memory.bookId !== bookId) {
      throw new LocalizedError('MEMORY_BOOK_MISMATCH', 'aiEntityFeedback.memoryWrongBook', {
        id: bookId,
      });
    }

    return memory as MemoryStorage;
  }

  /**
   * createMemoryWithId / updateMemory 顶部共用的四项必填字段校验。
   * 抽出后避免每个写操作重复 4 个 if-throw 分支。
   */
  private static assertMemoryFields(
    bookId: string,
    memoryId: string,
    content: string,
    summary: string,
    allowEmptyText = false,
  ): void {
    if (!bookId) {
      throw new LocalizedError('BOOK_ID_REQUIRED', 'aiEntityFeedback.bookRequired');
    }
    if (!memoryId) {
      throw new LocalizedError('MEMORY_ID_REQUIRED', 'aiEntityFeedback.memoryIdRequired');
    }
    // 同步 / 快照导入允许空正文 / 摘要（与 upsertMemoryForSync 一致），但仍须是字符串，
    // 避免损坏的远端数据把 undefined / 对象写进字符串字段
    if (typeof content !== 'string') {
      throw new LocalizedError('MEMORY_CONTENT_REQUIRED', 'aiEntityFeedback.memoryContentRequired');
    }
    if (typeof summary !== 'string') {
      throw new LocalizedError('MEMORY_SUMMARY_REQUIRED', 'aiEntityFeedback.memorySummaryRequired');
    }
    if (allowEmptyText) return;
    if (!content) {
      throw new LocalizedError('MEMORY_CONTENT_REQUIRED', 'aiEntityFeedback.memoryContentRequired');
    }
    if (!summary) {
      throw new LocalizedError('MEMORY_SUMMARY_REQUIRED', 'aiEntityFeedback.memorySummaryRequired');
    }
  }

  /**
   * 获取缓存键（bookId:memoryId）
   */
  /**
   * 创建 / 导入 Memory 后的共用收尾步骤：
   * 构建对外的 Memory 对象、更新缓存、失效书籍缓存、派发变更事件、入列 embedding 队列。
   */
  private static finalizeMemoryPersistence(
    memory: MemoryStorage,
    action: 'created' | 'imported',
  ): Memory {
    const result: Memory = {
      id: memory.id,
      bookId: memory.bookId,
      content: memory.content,
      summary: memory.summary,
      createdAt: memory.createdAt,
      updatedAt: memoryModifiedAt(memory),
      lastAccessedAt: memory.lastAccessedAt,
    };

    const cacheKey = this.getCacheKey(memory.bookId, memory.id);
    this.memoryCache.set(cacheKey, result);
    this.evictCacheIfNeeded();

    this.invalidateBookMemoryCache(memory.bookId);
    this.dispatchMemoryChanged({ bookId: memory.bookId, memoryId: result.id, action });
    EmbeddingQueue.enqueue(result.id, memory.bookId);

    return result;
  }

  private static getCacheKey(bookId: string, memoryId: string): string {
    return buildMemoryCacheKey(bookId, memoryId);
  }

  /**
   * 容量保护：若该书籍记忆数已达 MAX_MEMORIES_PER_BOOK，删除 lastAccessedAt 最旧的一条。
   * 在 createMemory / createMemoryWithId 的 insert 前调用，使用同一事务的 store/index 引用。
   */
  private static async evictOldestMemoryIfAtCapacity(
    store: MemoryStore,
    bookIdIndex: MemoryBookIdIndex,
    bookId: string,
  ): Promise<string | undefined> {
    const count = await bookIdIndex.count(bookId);
    if (count < MAX_MEMORIES_PER_BOOK) return;

    // 使用 getAll() 获取所有该书籍的记忆（利用索引，非常快）
    // 然后在内存中查找最旧的记录（内存操作比游标迭代快得多）
    const allMemories = (await bookIdIndex.getAll(bookId)) as MemoryStorage[];

    let oldestId: string | null = null;
    let oldestTime = Number.MAX_SAFE_INTEGER;

    for (const memory of allMemories) {
      if (memory.lastAccessedAt < oldestTime) {
        oldestTime = memory.lastAccessedAt;
        oldestId = memory.id;
      }
    }

    if (oldestId) {
      await store.delete(oldestId);
      return oldestId;
    }
    return undefined;
  }

  /**
   * 写路径（update / upsert 更新分支）共用的缓存同步步骤：
   * 1. 把 storage 折叠成对外 Memory 对象（不含 embeddings 字段）
   * 2. 更新单条 LRU 缓存，必要时触发淘汰
   * 3. 失效书籍级全量缓存
   * 4. 派发 memory-changed 事件
   *
   * 注意：embedding 队列入队策略因调用方而异（依赖 content/summary 是否变化），
   * 所以 enqueue 仍由各自调用方显式处理，不放进这个 helper。
   */
  private static syncCachesAfterMutation(
    bookId: string,
    memoryId: string,
    storage: MemoryStorage,
    action: 'imported' | 'updated',
  ): Memory {
    const result: Memory = {
      id: storage.id,
      bookId: storage.bookId,
      content: storage.content,
      summary: storage.summary,
      createdAt: storage.createdAt,
      updatedAt: memoryModifiedAt(storage),
      lastAccessedAt: storage.lastAccessedAt,
    };
    if (storage.embeddings !== undefined) result.embeddings = storage.embeddings;
    if (storage.embeddingModel !== undefined) result.embeddingModel = storage.embeddingModel;

    const cacheKey = this.getCacheKey(bookId, memoryId);
    this.memoryCache.set(cacheKey, result);
    this.evictCacheIfNeeded();
    this.invalidateBookMemoryCache(bookId);
    this.dispatchMemoryChanged({ bookId, memoryId, action });

    return result;
  }

  /**
   * 读取路径更新 lastAccessedAt 后的统一收尾：
   * - 同步进程内缓存，避免 recency 缓存短时间内仍是旧值
   * - 派发 accessed 事件供本地视图刷新，同步状态栏忽略此事件
   */
  private static syncAccessTimesAfterRead(
    bookId: string,
    memoryIds: string[],
    accessedAt: number,
  ): void {
    if (memoryIds.length === 0) return;
    const idSet = new Set(memoryIds);

    for (const memoryId of idSet) {
      const cacheKey = this.getCacheKey(bookId, memoryId);
      const cached = this.memoryCache.get(cacheKey);
      if (cached) {
        this.memoryCache.set(cacheKey, {
          ...cached,
          lastAccessedAt: accessedAt,
        });
      }
    }

    const cachedBook = this.bookMemoryCache.get(bookId);
    if (cachedBook) {
      this.bookMemoryCache.set(bookId, {
        data: cachedBook.data.map((memory) =>
          idSet.has(memory.id) ? { ...memory, lastAccessedAt: accessedAt } : memory,
        ),
        expiresAt: cachedBook.expiresAt,
      });
    }

    this.dispatchMemoryChanged({
      bookId,
      ...(idSet.size === 1 ? { memoryId: memoryIds[0] } : {}),
      action: 'accessed',
    });
  }

  /**
   * 批量更新记忆的访问时间（异步，不阻塞）
   */
  private static async updateAccessTimesBatch(memoryIds: string[], bookId: string): Promise<void> {
    if (memoryIds.length === 0) return;

    try {
      const now = Date.now();
      const updated = await this.touchMemoryRecords(bookId, memoryIds, now);
      this.syncAccessTimesAfterRead(
        bookId,
        updated.map((memory) => memory.id),
        now,
      );
    } catch (error) {
      // 静默失败，不影响主流程
      console.warn('Failed to batch update access times:', error);
    }
  }

  /**
   * 创建新的 Memory
   * 高性能优化版本：
   * 1. 使用延迟 ID 生成策略（只在碰撞时检查，避免获取所有 ID）
   * 2. 使用游标查找最旧的记录，避免加载所有数据到内存
   * 3. 最小化数据库查询次数
   */
  static async createMemory(bookId: string, content: string, summary: string): Promise<Memory> {
    if (!bookId) {
      throw new LocalizedError('BOOK_ID_REQUIRED', 'aiEntityFeedback.bookRequired');
    }
    if (!content) {
      throw new LocalizedError('MEMORY_CONTENT_REQUIRED', 'aiEntityFeedback.memoryContentRequired');
    }
    if (!summary) {
      throw new LocalizedError('MEMORY_SUMMARY_REQUIRED', 'aiEntityFeedback.memorySummaryRequired');
    }

    try {
      const { memory, evictedId } = await withMemoryWrite(async (store) => {
        const bookIdIndex = store.index('by-bookId');

        // 1. 容量保护：若已达上限则淘汰最旧一条
        const evictedId = await this.evictOldestMemoryIfAtCapacity(store, bookIdIndex, bookId);

        // 2. 生成唯一 ID（使用延迟检查策略，避免获取所有 ID）
        // 由于 8 位十六进制字符串的碰撞概率极低（16^8 = 4.3 亿），
        // 我们可以先生成 ID，然后检查是否存在，只在碰撞时重试
        let id: string | null = null;
        let attempts = 0;
        const maxAttempts = 10; // 理论上几乎不会超过 1 次

        while (attempts < maxAttempts) {
          const candidateId = generateShortId();
          // 快速检查 ID 是否已存在（只查询单个键，非常快）
          const existing = await store.get(candidateId);
          if (!existing) {
            // ID 不存在，可以使用
            id = candidateId;
            break;
          }
          attempts++;
        }

        if (!id) {
          throw new LocalizedError('ID_GENERATION_FAILED', 'aiEntityFeedback.uniqueIdFailed');
        }

        // 3. 创建新 Memory
        const now = Date.now();
        const memory: MemoryStorage = {
          id,
          bookId,
          content,
          summary,
          createdAt: now,
          updatedAt: now,
          lastAccessedAt: now,
        };

        await store.put(memory);
        return { memory, evictedId };
      });
      if (evictedId) this.memoryCache.delete(this.getCacheKey(bookId, evictedId));

      return this.finalizeMemoryPersistence(memory, 'created');
    } catch (error) {
      console.error('Failed to create memory:', error);
      throw new LocalizedError('MEMORY_CREATE_FAILED', 'aiEntityFeedback.memoryCreateFailed');
    }
  }

  /**
   * 同步专用：按远端条目原样 upsert 一个 Memory。
   *
   * 与 `createMemoryWithId` 的区别：
   * - 保留远端 `createdAt` / `updatedAt`，本地访问时间独立保留；
   *   上传时访问字段规范化为内容时间，不影响远端哈希
   * - 不强制写 `summary` 非空（远端导入场景允许空摘要）
   *
   * Embedding 处理（关键）：
   * `stripMemoryLocalFields` 在上传前会剥离 `embeddings` / `embeddingModel`，所以增量下载
   * 拿到的 Memory 通常不带本地向量。若文本未变化，应保留本地多向量；文本变化则重算。
   * 规则：
   * - 若 incoming 带 embeddings：按传入字段保留
   * - 若 incoming 不带 embeddings，但本地 IDB 已有且文本未变化：保留本地 embeddings
   * - 若 incoming 的 content/summary 相对本地发生变化：既有 embeddings 已陈旧，
   *   丢弃并入队 EmbeddingQueue 异步重算
   * - 旧版单向量 `embedding` 不再兼容：丢弃并入队重算
   */
  static async upsertMemoryForSync(memory: Memory): Promise<void> {
    if (!memory?.id) {
      throw new LocalizedError('MEMORY_ID_REQUIRED', 'aiEntityFeedback.memoryIdRequired');
    }
    if (!memory.bookId) {
      throw new LocalizedError('BOOK_ID_REQUIRED', 'aiEntityFeedback.bookRequired');
    }
    // 远端可能是空字符串，但必须是字符串：损坏数据不能写进字符串字段
    if (typeof memory.content !== 'string') {
      throw new LocalizedError('MEMORY_CONTENT_REQUIRED', 'aiEntityFeedback.memoryContentRequired');
    }
    if (typeof memory.summary !== 'string') {
      throw new LocalizedError('MEMORY_SUMMARY_REQUIRED', 'aiEntityFeedback.memorySummaryRequired');
    }
    const { storage, embeddingDecision } = await withMemoryWrite(async (store) => {
      const existing = (await store.get(memory.id)) as MemoryStorage | undefined;

      // 跨 book ID 冲突守卫：`memories` store 仅以 id 为主键。若同步路径盲目 put，
      // 另一本书里恰好同 id 的记录会被静默改 bookId / 覆盖。Memory id 是 8 位 hex，
      // 碰撞罕见但不是零——必须显式拒绝，让上层看到错误并回退到冲突解决。
      if (existing && existing.bookId !== memory.bookId) {
        throw new LocalizedError('MEMORY_ID_CONFLICT', 'aiEntityFeedback.memoryIdConflict', {
          id: memory.id,
        });
      }

      const storage: MemoryStorage = {
        id: memory.id,
        bookId: memory.bookId,
        content: memory.content,
        summary: memory.summary,
        createdAt: memory.createdAt,
        updatedAt: memoryModifiedAt(memory),
        lastAccessedAt: existing?.lastAccessedAt ?? memoryModifiedAt(memory),
      };

      const embeddingDecision = resolveSyncEmbeddings(memory, existing);
      if (embeddingDecision.embeddings) storage.embeddings = embeddingDecision.embeddings;
      if (embeddingDecision.embeddingModel) {
        storage.embeddingModel = embeddingDecision.embeddingModel;
      }

      await store.put(storage);
      return { storage, embeddingDecision };
    });

    if (embeddingDecision.shouldEnqueueRecompute) {
      EmbeddingQueue.enqueue(memory.id, memory.bookId);
    }

    const cachedMemory: Memory = {
      id: storage.id,
      bookId: storage.bookId,
      content: storage.content,
      summary: storage.summary,
      createdAt: storage.createdAt,
      updatedAt: memoryModifiedAt(storage),
      lastAccessedAt: storage.lastAccessedAt,
    };
    if (storage.embeddings !== undefined) cachedMemory.embeddings = storage.embeddings;
    if (storage.embeddingModel !== undefined) cachedMemory.embeddingModel = storage.embeddingModel;

    const cacheKey = this.getCacheKey(memory.bookId, memory.id);
    this.memoryCache.set(cacheKey, cachedMemory);
    this.evictCacheIfNeeded();
    this.invalidateBookMemoryCache(memory.bookId);
    this.dispatchMemoryChanged({ bookId: memory.bookId, memoryId: memory.id, action: 'imported' });
  }

  /**
   * 以指定 ID 创建 Memory（用于同步/导入）
   * 注意：普通创建请使用 createMemory()，它会自动生成全局唯一的短 ID。
   */
  static async createMemoryWithId(
    bookId: string,
    memoryId: string,
    content: string,
    summary: string,
    timestamps?: { createdAt?: number; lastAccessedAt?: number; updatedAt?: number },
    options?: { allowEmptyText?: boolean },
  ): Promise<Memory> {
    this.assertMemoryFields(bookId, memoryId, content, summary, options?.allowEmptyText);
    const input: MemoryWithIdInput = { bookId, id: memoryId, content, summary, timestamps };

    try {
      const written = await withMemoryWrite((store) => this.putMemoryWithId(store, input));
      return this.finishMemoryWithId(input, written);
    } catch (error) {
      console.error('Failed to create memory with id:', error);
      if (error instanceof Error) {
        throw error;
      }
      throw new LocalizedError('MEMORY_CREATE_FAILED', 'aiEntityFeedback.memoryCreateFailed');
    }
  }

  /**
   * 一批带固定 ID 的 Memory 在一次事务里写入（整份导入 / 恢复用）。
   * 每条的规则与 createMemoryWithId 相同（保留时间、同 ID 更新、容量淘汰、缓存、变更事件、
   * 嵌入队列）；任何一条不合法或写入失败，整批都不写入。逐条各开一个事务时，几百上千条
   * 记忆要提交同样多次事务，每次还各推进一遍书籍序号。
   */
  static async createMemoriesWithIds(
    inputs: readonly MemoryWithIdInput[],
    options?: { allowEmptyText?: boolean },
  ): Promise<void> {
    for (const input of inputs)
      this.assertMemoryFields(
        input.bookId,
        input.id,
        input.content,
        input.summary,
        options?.allowEmptyText,
      );
    if (inputs.length === 0) return;
    const written = await withMemoryWrite(async (store) => {
      const results: WrittenMemoryWithId[] = [];
      for (const input of inputs) results.push(await this.putMemoryWithId(store, input));
      return results;
    });
    inputs.forEach((input, index) => this.finishMemoryWithId(input, written[index]!));
  }

  /** 在调用方的事务里写入一条带固定 ID 的 Memory：已有同 ID 则更新，否则新建（必要时先淘汰）。 */
  private static async putMemoryWithId(
    store: MemoryStore,
    { bookId, id: memoryId, content, summary, timestamps }: MemoryWithIdInput,
  ): Promise<WrittenMemoryWithId> {
    const existing = await store.get(memoryId);
    if (existing && existing.bookId !== bookId)
      throw new LocalizedError('MEMORY_ID_CONFLICT', 'aiEntityFeedback.memoryIdConflict', {
        id: memoryId,
      });
    const evictedId = existing
      ? undefined
      : await this.evictOldestMemoryIfAtCapacity(store, store.index('by-bookId'), bookId);
    const textChanged = Boolean(
      existing && (existing.content !== content || existing.summary !== summary),
    );
    const baseExisting = existing
      ? (() => {
          if (!textChanged) return existing;
          const {
            embeddings: _oldEmbeddings,
            embeddingModel: _oldModel,
            embedding: _legacyEmbedding,
            ...cleanExisting
          } = existing as MemoryStorage & { embedding?: number[] };
          return cleanExisting;
        })()
      : undefined;
    const memory: MemoryStorage = baseExisting
      ? {
          ...baseExisting,
          content,
          summary,
          ...mergeTimestampsForUpdate(existing!, timestamps),
          updatedAt:
            timestamps?.updatedAt ??
            (textChanged
              ? (timestamps?.lastAccessedAt ?? Date.now())
              : memoryModifiedAt(existing!)),
        }
      : {
          id: memoryId,
          bookId,
          content,
          summary,
          ...buildNewMemoryTimestamps(timestamps, Date.now()),
          updatedAt:
            timestamps?.updatedAt ??
            timestamps?.lastAccessedAt ??
            timestamps?.createdAt ??
            Date.now(),
        };
    await store.put(memory);
    return { existing, memory, evictedId };
  }

  /** putMemoryWithId 所在事务提交后的收尾：缓存、变更事件、嵌入队列。 */
  private static finishMemoryWithId(
    { bookId, id: memoryId, content, summary }: MemoryWithIdInput,
    { existing, memory, evictedId }: WrittenMemoryWithId,
  ): Memory {
    if (evictedId) this.memoryCache.delete(this.getCacheKey(bookId, evictedId));
    if (!existing) return this.finalizeMemoryPersistence(memory, 'imported');
    const result = this.syncCachesAfterMutation(bookId, memoryId, memory, 'imported');
    if (existing.content !== content || existing.summary !== summary)
      EmbeddingQueue.enqueue(memoryId, bookId);
    return result;
  }

  private static async touchMemoryRecords(
    bookId: string,
    memoryIds: string[],
    now = Date.now(),
  ): Promise<MemoryStorage[]> {
    return withMemoryWrite(async (store) => {
      const result: MemoryStorage[] = [];
      for (const id of memoryIds) {
        const memory = await store.get(id);
        if (!memory || memory.bookId !== bookId) continue;
        const updated = { ...memory, updatedAt: memoryModifiedAt(memory), lastAccessedAt: now };
        await store.put(updated);
        result.push(updated);
      }
      return result;
    });
  }

  /**
   * 根据 ID 获取 Memory
   */
  static async getMemory(bookId: string, memoryId: string): Promise<Memory | null> {
    if (!bookId) {
      throw new LocalizedError('BOOK_ID_REQUIRED', 'aiEntityFeedback.bookRequired');
    }
    if (!memoryId) {
      throw new LocalizedError('MEMORY_ID_REQUIRED', 'aiEntityFeedback.memoryIdRequired');
    }

    const cacheKey = this.getCacheKey(bookId, memoryId);

    // 先检查缓存
    const cachedMemory = this.memoryCache.get(cacheKey);
    if (cachedMemory) {
      // 更新缓存访问顺序（LRU）
      this.touchCache(cacheKey);
      // 异步更新数据库中的访问时间（不阻塞返回）
      this.updateAccessTimeInDB(bookId, memoryId).catch((error) => {
        console.warn('Failed to update access time in DB:', error);
      });
      return cachedMemory;
    }

    try {
      const updatedMemory = (await this.touchMemoryRecords(bookId, [memoryId]))[0];
      if (!updatedMemory) return null;
      const now = updatedMemory.lastAccessedAt;

      const result = storageToMemoryWithEmbedding(updatedMemory);

      // 更新缓存
      this.memoryCache.set(cacheKey, result);
      this.evictCacheIfNeeded();
      this.syncAccessTimesAfterRead(bookId, [memoryId], now);

      return result;
    } catch (error) {
      console.error('Failed to get memory:', error);
      throw new LocalizedError('MEMORY_GET_FAILED', 'aiEntityFeedback.memoryGetFailed');
    }
  }

  /**
   * 异步更新数据库中的访问时间（用于缓存命中时）
   */
  private static async updateAccessTimeInDB(bookId: string, memoryId: string): Promise<void> {
    try {
      const updated = (await this.touchMemoryRecords(bookId, [memoryId]))[0];
      if (updated) this.syncAccessTimesAfterRead(bookId, [memoryId], updated.lastAccessedAt);
    } catch (error) {
      // 静默失败，不影响主流程
      console.warn('Failed to update access time in DB:', error);
    }
  }

  /**
   * 搜索 Memory，并返回与生产注入一致的完整分数。
   *
   * 默认的取舍与翻译注入相同：相关度达到阈值的按从高到低取前 limit 条。
   * `ranked` 用于调用方自己判断相关性的主动搜索：只去掉完全没有命中的条目，
   * 其余按分数从高到低取前 limit 条，不套用阈值。
   */
  static async searchMemoriesWithScores(
    bookId: string,
    query: string,
    limit = 8,
    language?: AppLocale,
    options: { ranked?: boolean; rerank?: boolean } = {},
  ): Promise<SearchHit[]> {
    if (!bookId) {
      throw new LocalizedError('BOOK_ID_REQUIRED', 'aiEntityFeedback.bookRequired');
    }
    if (!query || !query.trim()) {
      throw new LocalizedError('MEMORY_QUERY_REQUIRED', 'aiEntityFeedback.memoryQueryRequired');
    }

    const queryText = query.trim();

    try {
      const allMemories = await this.getAllBookMemories(bookId);

      const { chunkEmbeddings, expectedModelVersion, expandedQuery } = await prepareMemoryQuery(
        bookId,
        queryText,
        language,
      );
      const { scoreMemoriesBatch, selectTopRelevant, DEFAULT_MIN_SCORE } =
        await import('src/services/memory-scoring');
      const now = Date.now();
      // 只传查询、不传原文：按搜索打分，查询与记忆文本的字面重合计入字面证据。
      const scored = scoreMemoriesBatch(allMemories, {
        chunkEntities: [],
        rawQuery: expandedQuery,
        chunkEmbeddings: chunkEmbeddings.length > 0 ? chunkEmbeddings : undefined,
        now,
        expectedModelVersion,
      });

      // 默认方式与翻译注入用同一个相关度阈值：AI 通过 search_memories 看到的，
      // 就是注入阶段会带出的那一类记忆。
      let minScore = DEFAULT_MIN_SCORE;
      try {
        const { useSettingsStore } = await import('src/stores/settings');
        const cfg = useSettingsStore().settings?.memoryInjection;
        if (typeof cfg?.minScoreThreshold === 'number') minScore = cfg.minScoreThreshold;
      } catch {
        /* 保持默认 */
      }

      const count = Math.max(1, limit);
      const canRank = !!expectedModelVersion && options.rerank !== false;
      const poolSize = canRank ? Math.max(4, count) : count;
      const pool: SearchHit[] = options.ranked
        ? scored
            .filter((s) => s.breakdown.keyword > 0 || s.breakdown.semantic > 0)
            .sort((a, b) => b.breakdown.total - a.breakdown.total)
            .slice(0, poolSize)
        : selectTopRelevant(scored, minScore, poolSize);

      if (canRank) await rerankMemorySearch(queryText, pool);
      const filtered = pool.slice(0, count);

      const resultIds = filtered.map((s) => s.memory.id);
      if (resultIds.length > 0) {
        this.updateAccessTimesBatch(resultIds, bookId).catch((error) => {
          console.warn('Failed to update access times asynchronously:', error);
        });
      }

      return filtered;
    } catch (error) {
      console.error('Failed to search memories:', error);
      throw new LocalizedError('MEMORY_SEARCH_FAILED', 'aiEntityFeedback.memorySearchFailed');
    }
  }

  /** 搜索 Memory 的简化入口，只返回记忆实体。 */
  static async searchMemories(
    bookId: string,
    query: string,
    language?: AppLocale,
    options: { rerank?: boolean } = {},
  ): Promise<Memory[]> {
    const scored = await this.searchMemoriesWithScores(bookId, query, 8, language, options);
    return scored.map((item) => item.memory);
  }

  /**
   * 更新 Memory
   */
  static async updateMemory(
    bookId: string,
    memoryId: string,
    content: string,
    summary: string,
    /** 保留指定的 lastAccessedAt（用于同步场景，避免覆盖远程时间戳） */
    preserveLastAccessedAt?: number,
  ): Promise<Memory> {
    this.assertMemoryFields(bookId, memoryId, content, summary);

    try {
      const { memory, updatedMemory } = await withMemoryWrite(async (store) => {
        const memory = await this.loadOwnedMemoryOrThrow(bookId, memoryId, store);
        const textChanged = memory.content !== content || memory.summary !== summary;
        const baseMemory = (() => {
          if (!textChanged) return memory;
          const {
            embeddings: _oldEmbeddings,
            embeddingModel: _oldModel,
            embedding: _legacyEmbedding,
            ...cleanMemory
          } = memory as MemoryStorage & { embedding?: number[] };
          return cleanMemory;
        })();
        const updatedMemory: MemoryStorage = {
          ...baseMemory,
          content,
          summary,
          lastAccessedAt: preserveLastAccessedAt ?? Date.now(),
          updatedAt: textChanged
            ? (preserveLastAccessedAt ?? Date.now())
            : memoryModifiedAt(memory),
        };
        await store.put(updatedMemory);
        return { memory, updatedMemory };
      });

      const result = this.syncCachesAfterMutation(bookId, memoryId, updatedMemory, 'updated');

      // 仅在文本内容实际变化时重新入队嵌入(避免无意义重算)
      if (memory.summary !== summary || memory.content !== content) {
        EmbeddingQueue.enqueue(memoryId, bookId);
      }

      return result;
    } catch (error) {
      console.error('Failed to update memory:', error);
      if (error instanceof Error) {
        throw error;
      }
      throw new LocalizedError('MEMORY_UPDATE_FAILED', 'aiEntityFeedback.memoryUpdateFailed');
    }
  }

  /**
   * 删除 Memory
   */
  static async deleteMemory(
    bookId: string,
    memoryId: string,
    options?: { skipCloudTombstone?: boolean },
  ): Promise<void> {
    if (!bookId) {
      throw new LocalizedError('BOOK_ID_REQUIRED', 'aiEntityFeedback.bookRequired');
    }
    if (!memoryId) {
      throw new LocalizedError('MEMORY_ID_REQUIRED', 'aiEntityFeedback.memoryIdRequired');
    }

    try {
      await withMemoryWrite(async (store) => {
        await this.loadOwnedMemoryOrThrow(bookId, memoryId, store);
        await store.delete(memoryId);
      });
      EmbeddingQueue.cancel(memoryId);

      // 记录到删除列表（防止远程同步恢复已删除的 Memory）
      try {
        const settingsStore = useSettingsStore();
        const gistSync = settingsStore.gistSync;
        const deletedMemoryIds = gistSync.deletedMemoryIds || [];

        if (!deletedMemoryIds.find((record) => record.id === memoryId)) {
          deletedMemoryIds.push({
            id: memoryId,
            bookId,
            deletedAt: Date.now(),
          });
          await settingsStore.updateGistSync({
            deletedMemoryIds,
          });
        }
      } catch {
        // 记录删除记录失败不应阻止删除操作本身
        console.warn(`[MemoryService] 记录 Memory ${memoryId} 的删除记录失败`);
      }

      // 同步记录 Tsukuyomi Cloud 记忆删除墓碑，供增量云同步删除远端记录
      if (!options?.skipCloudTombstone) {
        try {
          await CloudVaultMetaService.markItemDeletedLocally({
            vaultKey: cloudMemoryKey(bookId, memoryId),
            kind: 'memory',
            bookId,
            itemId: memoryId,
          });
        } catch {
          // 记录云端删除墓碑失败不应阻止本地删除操作
        }
      }

      // 清除缓存
      const cacheKey = this.getCacheKey(bookId, memoryId);
      this.memoryCache.delete(cacheKey);

      // 清除该书籍的搜索结果缓存（因为删除了记忆）

      this.invalidateBookMemoryCache(bookId);

      this.dispatchMemoryChanged({ bookId, memoryId, action: 'deleted' });
    } catch (error) {
      console.error('Failed to delete memory:', error);
      if (error instanceof Error) {
        throw error;
      }
      throw new LocalizedError('MEMORY_DELETE_FAILED', 'aiEntityFeedback.memoryDeleteFailed');
    }
  }

  /**
   * 读取路径共用：把一组 MemoryStorage 转成对外 Memory，同时顺便把每条写入单条缓存，
   * 最后触发一次 LRU 淘汰。由 getAll / getRecent 两个热读入口共用。
   */
  private static mapMemoriesWithCache(memories: MemoryStorage[], bookId: string): Memory[] {
    const results = memories.map((memory) => {
      const result = storageToMemoryWithEmbedding(memory);
      const cacheKey = this.getCacheKey(bookId, memory.id);
      this.memoryCache.set(cacheKey, result);
      return result;
    });
    this.evictCacheIfNeeded();
    return results;
  }

  /**
   * 清理指定书籍的全量缓存：CRUD 写路径调用；其他标签页写入了向量时由收到通知的一方调用，
   * 避免 60 秒缓存期内仍读到旧数据。
   */
  static invalidateBookMemoryCache(bookId: string): void {
    this.bookMemoryCache.delete(bookId);
  }

  /**
   * 清空所有 Memory —— 用于"导入备份"这类覆盖语义：先清所有本地 memories，
   * 再按快照内容重建。清空 IDB + 进程内两级缓存。队列里残留的 memoryId 会在
   * `processMemoryBatch` 里 lookup miss 自然跳过，不必在此显式 purge。
   */
  static async clearAllMemories(): Promise<void> {
    await withMemoryWrite((store) => store.clear());
    this.memoryCache.clear();
    this.bookMemoryCache.clear();
  }

  /** 内部回滚保留 ID、时间和本地向量，不提交新的嵌入任务。 */
  static async rollbackMemories(memories: Memory[]): Promise<void> {
    await withMemoryWrite(async (store) => {
      await store.clear();
      for (const memory of memories) await store.put(memory);
    });
    this.memoryCache.clear();
    this.bookMemoryCache.clear();
  }

  /**
   * 获取指定书籍的所有 Memory(带 60s TTL 缓存,返回的 Memory 保留 embeddings 字段)。
   * 供记忆注入打分模块使用:同一翻译任务中多次分块只会读一次 IDB。
   */
  static async getAllBookMemories(bookId: string): Promise<Memory[]> {
    if (!bookId) {
      throw new LocalizedError('BOOK_ID_REQUIRED', 'aiEntityFeedback.bookRequired');
    }

    const now = Date.now();
    const cached = this.bookMemoryCache.get(bookId);
    if (cached && cached.expiresAt > now) {
      return cached.data;
    }

    try {
      const db = await getDB();
      const index = db.transaction('memories', 'readonly').store.index('by-bookId');
      const rows = (await index.getAll(bookId)) as MemoryStorage[];
      const memories = rows.map((row) => storageToMemoryWithEmbedding(row));

      this.bookMemoryCache.set(bookId, {
        data: memories,
        expiresAt: now + this.BOOK_CACHE_TTL_MS,
      });

      return memories;
    } catch (error) {
      console.error('Failed to get all book memories:', error);
      throw new LocalizedError('MEMORY_BOOK_LIST_FAILED', 'aiEntityFeedback.memoryBookListFailed');
    }
  }

  /**
   * 仅写入 embeddings 字段(不更新 lastAccessedAt,不影响 Gist 同步 dirty flag)。
   * 会 dispatch 'embedding-updated' 事件供 UI 徽章订阅,但不触发 CRUD 类的 memory-changed。
   *
   * 设计约束:
   * - 直接 IDB put,绕过 updateMemory 公共入口,避免在嵌入队列批量写回时再次触发 CRUD diff 判断
   * - 不 dispatch 'memory-changed',避免 UI 将此视作"用户可见"的修改(badge 渲染由专门的
   *   'embedding-updated' 事件或组件轮询 bookMemoryCache 处理)
   * - 同步更新 memoryCache / bookMemoryCache 中的对应条目,使打分立即可见
   *
   * 错误处理：底层 IDB put 失败（配额 / 事务中止）会抛出到调用方；不在此处吞掉。
   * 若写入失败，`memoryCache` / `bookMemoryCache` 与 'embedding-updated' 事件都不会更新。
   * 记录不存在不视为错误（resolve + 无 side effect）。
   */
  static async updateMemoryEmbeddingOnly(
    memoryId: string,
    embeddings: number[][],
    embeddingModel: string,
  ): Promise<void> {
    // 三项参数校验 + IDB put 统一走 leaf `updateMemoryEmbeddingInDB`，
    // 失败直接抛出；缓存刷新与事件派发只在写入成功后执行。
    await updateMemoryEmbeddingInDB(memoryId, embeddings, embeddingModel);

    // 记录被删除的合法边界：没有 bookId 就跳过缓存 / 事件。
    const bookId = await lookupMemoryBookId(memoryId);
    if (!bookId) return;

    syncMemoryEmbeddingCaches(bookId, memoryId, embeddings, embeddingModel);
    // 'embedding-updated' 事件供 UI 徽章订阅；复用 memory-changed 通道但 action 明确区分。
    this.dispatchMemoryChanged({ bookId, memoryId, action: 'embedding-updated' });
  }

  /**
   * 获取指定书籍的所有 Memory（用于调试/管理）
   */
  static async getAllMemories(bookId: string): Promise<Memory[]> {
    if (!bookId) {
      throw new LocalizedError('BOOK_ID_REQUIRED', 'aiEntityFeedback.bookRequired');
    }

    try {
      const db = await getDB();
      const index = db.transaction('memories', 'readonly').store.index('by-bookId');
      const allMemories = await index.getAll(bookId);

      // 按最后访问时间倒序排序
      allMemories.sort((a, b) => b.lastAccessedAt - a.lastAccessedAt);

      return this.mapMemoriesWithCache(allMemories as MemoryStorage[], bookId);
    } catch (error) {
      console.error('Failed to get all memories:', error);
      throw new LocalizedError('MEMORY_LIST_FAILED', 'aiEntityFeedback.memoryAllFailed');
    }
  }

  /**
   * 批量获取多本书籍的所有 Memory
   * @param bookIds 书籍 ID 列表
   * @returns Map<bookId, Memory[]> 按书籍 ID 分组的 Memory 列表
   */
  static async getAllMemoriesForBooks(bookIds: string[]): Promise<Map<string, Memory[]>> {
    if (!bookIds || bookIds.length === 0) {
      return new Map();
    }

    const result = new Map<string, Memory[]>();

    // 并发加载所有书籍的 Memory
    await Promise.all(
      bookIds.map(async (bookId) => {
        try {
          const memories = await this.getAllMemories(bookId);
          if (memories.length > 0) {
            result.set(bookId, memories);
          }
        } catch (error) {
          console.warn(`[MemoryService] 加载书籍 ${bookId} 的 Memory 失败:`, error);
          // 不中断其他书籍的加载
        }
      }),
    );

    return result;
  }

  /**
   * 批量获取多本书籍的所有 Memory（返回扁平数组）
   * @param bookIds 书籍 ID 列表
   * @returns 所有书籍的 Memory 扁平数组
   */
  static async getAllMemoriesForBooksFlat(bookIds: string[]): Promise<Memory[]> {
    const memoriesMap = await this.getAllMemoriesForBooks(bookIds);
    const allMemories: Memory[] = [];
    for (const memories of memoriesMap.values()) {
      allMemories.push(...memories);
    }
    return allMemories;
  }

  /** 全库 Memory 总数（所有书籍），用于显示导入会覆盖多少数据 */
  static async countAllMemories(): Promise<number> {
    return (await getDB()).count('memories');
  }

  /** 单本书籍的 Memory 总数，走 by-bookId 索引轻量计数（不读取正文或向量） */
  static async countBookMemories(bookId: string): Promise<number> {
    if (!bookId) return 0;
    return (await getDB()).countFromIndex('memories', 'by-bookId', bookId);
  }

  /**
   * 获取最近的 Memory（用于 AI 上下文）
   * @param bookId 书籍 ID
   * @param limit 返回的记忆数量限制（默认 10）
   * @param sortBy 排序方式：'createdAt' 按创建时间，'lastAccessedAt' 按最后访问时间（默认）
   * @param updateAccessTime 是否更新最后访问时间（默认 true）
   * @returns 最近的 Memory 列表
   */
  static async getRecentMemories(
    bookId: string,
    limit: number = 10,
    sortBy: 'createdAt' | 'lastAccessedAt' = 'lastAccessedAt',
    updateAccessTime: boolean = true,
  ): Promise<Memory[]> {
    if (!bookId) {
      throw new LocalizedError('BOOK_ID_REQUIRED', 'aiEntityFeedback.bookRequired');
    }
    if (limit <= 0) {
      throw new LocalizedError('MEMORY_LIMIT_INVALID', 'aiEntityFeedback.memoryLimitInvalid');
    }

    try {
      const db = await getDB();
      const index = db.transaction('memories', 'readonly').store.index('by-bookId');
      const allMemories = await index.getAll(bookId);

      // 按指定字段排序
      if (sortBy === 'createdAt') {
        allMemories.sort((a, b) => b.createdAt - a.createdAt);
      } else {
        allMemories.sort((a, b) => b.lastAccessedAt - a.lastAccessedAt);
      }

      // 取前 limit 条
      const recentMemories = allMemories.slice(0, limit);

      // 如果需要更新访问时间
      if (updateAccessTime && recentMemories.length > 0) {
        const now = Date.now();
        const updatedMemories = await this.touchMemoryRecords(
          bookId,
          recentMemories.map((memory) => memory.id),
          now,
        );

        // 返回更新后的记忆
        const results = updatedMemories.map((memory) => {
          const result = storageToMemoryWithEmbedding(memory as MemoryStorage);
          result.lastAccessedAt = now;

          const cacheKey = this.getCacheKey(bookId, memory.id);
          this.memoryCache.set(cacheKey, result);
          return result;
        });

        this.evictCacheIfNeeded();
        this.syncAccessTimesAfterRead(
          bookId,
          results.map((memory) => memory.id),
          now,
        );
        return results;
      }

      // 返回未更新的记忆
      return this.mapMemoriesWithCache(recentMemories as MemoryStorage[], bookId);
    } catch (error) {
      console.error('Failed to get recent memories:', error);
      throw new LocalizedError('MEMORY_RECENT_FAILED', 'aiEntityFeedback.memoryRecentFailed');
    }
  }
}
