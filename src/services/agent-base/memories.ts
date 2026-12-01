import type { AppLocale } from 'src/models/locale';
import type { Memory } from 'src/models/memory';
import { MemoryService } from 'src/services/memory-service';

/**
 * 基底 · 记忆：列出、搜索、新增、更新与删除。
 * 站内 Agent 的工具（list_memories / search_memories / create_memory 等）与外部 Agent（MCP）
 * 的工具（list_memories / search_memories / upsert_memory / delete_memories）都走这里；
 * 两边只在各自的默认值（每页条数、默认排序、搜索是否排序、空查询是否允许）与结果的
 * 呈现上不同。
 */

export type MemorySortKey = 'createdAt' | 'lastAccessedAt';

export interface MemoryListOptions {
  sortBy: MemorySortKey;
  /** 跳过的条数（调用方已按自己的规则取整） */
  offset: number;
  /** 这一页最多几条（调用方已按自己的上限截断） */
  limit: number;
}

export interface MemoryPage {
  memories: Memory[];
  /** 分页之前的总数 */
  total: number;
  offset: number;
  limit: number;
  hasMore: boolean;
  /** 下一页的 offset；没有更多时为 null */
  nextOffset: number | null;
}

/** 分页列出一本书的全部记忆：按给定的时间从新到旧，同一时刻按 ID 排，保证翻页顺序稳定 */
export async function listMemories(
  bookId: string,
  options: MemoryListOptions,
): Promise<MemoryPage> {
  const { sortBy, offset, limit } = options;
  const all = [...(await MemoryService.getAllMemories(bookId))].sort(
    (a, b) => b[sortBy] - a[sortBy] || a.id.localeCompare(b.id),
  );
  const memories = all.slice(offset, offset + limit);
  const hasMore = offset + memories.length < all.length;
  return {
    memories,
    total: all.length,
    offset,
    limit,
    hasMore,
    nextOffset: hasMore ? offset + memories.length : null,
  };
}

export interface MemorySearchOptions {
  /** 最多返回几条 */
  limit: number;
  /** 扩展查询时取哪种语言的译名；不给时由记忆服务按书的目标语言决定 */
  language?: AppLocale | undefined;
  /**
   * true：按相关度排序返回有任何匹配的记忆，由调用方自己看分数判断；
   * false：套用翻译注入时的相关度阈值，只返回足够相关的记忆。
   */
  ranked: boolean;
  /** 查询为空时：reject 报错；recent 改为列出最近访问的记忆 */
  emptyQuery: 'reject' | 'recent';
}

export interface MemoryHit {
  memory: Memory;
  /** 相关度总分；列出最近记忆时没有 */
  score?: number;
}

export type MemorySearchResult =
  | { ok: false; reason: 'QUERY_REQUIRED' }
  | {
      ok: true;
      mode: 'search' | 'recent';
      /** 去掉首尾空白之后的查询 */
      query: string;
      hits: MemoryHit[];
    };

/** 混合关键词与语义检索记忆 */
export async function searchMemories(
  bookId: string,
  rawQuery: unknown,
  options: MemorySearchOptions,
): Promise<MemorySearchResult> {
  const query = typeof rawQuery === 'string' ? rawQuery.trim() : '';
  if (!query) {
    if (options.emptyQuery === 'reject') return { ok: false, reason: 'QUERY_REQUIRED' };
    // 只是浏览：不刷新访问时间
    const recent = await MemoryService.getRecentMemories(
      bookId,
      options.limit,
      'lastAccessedAt',
      false,
    );
    return { ok: true, mode: 'recent', query, hits: recent.map((memory) => ({ memory })) };
  }
  const scored = await MemoryService.searchMemoriesWithScores(
    bookId,
    query,
    options.limit,
    options.language,
    { ranked: options.ranked },
  );
  return {
    ok: true,
    mode: 'search',
    query,
    hits: scored.map(({ memory, breakdown }) => ({ memory, score: breakdown.total })),
  };
}

/** 按 ID 读取一条记忆；没有时为 null */
export function getMemory(bookId: string, id: string): Promise<Memory | null> {
  return MemoryService.getMemory(bookId, id);
}

/**
 * 与一组关键词相关的记忆，只带回 ID 与摘要（附在术语、角色、段落等查询结果里，需要全文时
 * 再按 ID 读取）。没有书或关键词时为空；搜索出错也当作没有，不影响主结果。
 */
export async function findRelatedMemories(
  bookId: string,
  keywords: readonly string[],
  limit: number,
  language?: AppLocale,
): Promise<Array<{ id: string; summary: string }>> {
  if (!bookId || !keywords || keywords.length === 0) return [];
  try {
    const memories = await MemoryService.searchMemories(bookId, keywords.join(' '), language);
    return memories.slice(0, limit).map((memory) => ({ id: memory.id, summary: memory.summary }));
  } catch (error) {
    console.warn('Failed to search related memories:', error);
    return [];
  }
}

export type MemoryFieldsResult =
  | { ok: true; content: string; summary: string }
  | { ok: false; reason: 'CONTENT_REQUIRED' | 'SUMMARY_REQUIRED' };

/** 内容与摘要都必须有内容，去掉首尾空白；两项都缺时先报内容 */
export function parseMemoryFields(input: {
  content?: unknown;
  summary?: unknown;
}): MemoryFieldsResult {
  const content = typeof input.content === 'string' ? input.content.trim() : '';
  const summary = typeof input.summary === 'string' ? input.summary.trim() : '';
  if (!content) return { ok: false, reason: 'CONTENT_REQUIRED' };
  if (!summary) return { ok: false, reason: 'SUMMARY_REQUIRED' };
  return { ok: true, content, summary };
}

export interface MemorySaveInput {
  /** 已有记忆的 ID */
  id?: unknown;
  content?: unknown;
  summary?: unknown;
}

export type MemorySaveResult =
  | {
      ok: true;
      memory: Memory;
      action: 'created' | 'updated';
      /** 更新之前的记忆（撤销用） */
      previous?: Memory;
    }
  | { ok: false; reason: 'CONTENT_REQUIRED' | 'SUMMARY_REQUIRED' | 'ID_REQUIRED' | 'NOT_FOUND' };

/**
 * 新增或更新一条记忆。先校验内容与摘要，再看 ID。
 * @param options.mode create 只新建（不看 ID）；update 必须给 ID；upsert 给了 ID 就更新、否则新建
 */
export async function saveMemory(
  bookId: string,
  input: MemorySaveInput,
  options: { mode: 'create' | 'update' | 'upsert' },
): Promise<MemorySaveResult> {
  const fields = parseMemoryFields(input);
  if (!fields.ok) return fields;
  const { content, summary } = fields;

  const id = options.mode !== 'create' && typeof input.id === 'string' ? input.id.trim() : '';
  if (!id) {
    if (options.mode === 'update') return { ok: false, reason: 'ID_REQUIRED' };
    const memory = await MemoryService.createMemory(bookId, content, summary);
    return { ok: true, memory, action: 'created' };
  }
  const previous = await MemoryService.getMemory(bookId, id);
  if (!previous) return { ok: false, reason: 'NOT_FOUND' };
  const memory = await MemoryService.updateMemory(bookId, id, content, summary);
  return { ok: true, memory, action: 'updated', previous };
}

export type MemoryDeleteResult =
  /** previous 是删除之前的记忆 */
  { ok: true; previous: Memory } | { ok: false; reason: 'NOT_FOUND' };

/** 按 ID 删除一条记忆 */
export async function deleteMemory(bookId: string, id: string): Promise<MemoryDeleteResult> {
  const previous = await MemoryService.getMemory(bookId, id);
  if (!previous) return { ok: false, reason: 'NOT_FOUND' };
  await MemoryService.deleteMemory(bookId, id);
  return { ok: true, previous };
}
