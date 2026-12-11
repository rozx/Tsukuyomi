import type { AppLocale } from 'src/models/locale';
import type { Memory } from 'src/models/memory';
import { MemoryService } from 'src/services/memory-service';
import { TOOL_LIMITS } from '../tooling/tool-catalog';
import { parseLimit, parseNonNegativeInt } from '../tooling/tool-args';

/**
 * 基底 · 记忆：列出、搜索、新增、更新、删除与整批导入。
 * 站内 Agent 的工具（list_memories / search_memories / create_memory 等）、外部 Agent（MCP）
 * 的工具（list_memories / search_memories / upsert_memory / delete_memories）与界面上的
 * 记忆面板都走这里；两个通道的每页条数、默认排序与空查询的处理相同，只在搜索是否按分数排序
 * 与结果的呈现上不同。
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

/** 读 list_memories 的参数：两个通道的默认排序、默认条数与上限相同（取自工具目录） */
export function readMemoryListRequest(args: Record<string, unknown>): MemoryListOptions {
  return {
    sortBy: args.sort_by === 'lastAccessedAt' ? 'lastAccessedAt' : 'createdAt',
    offset: parseNonNegativeInt(args.offset, 0),
    limit: parseLimit(args.limit, TOOL_LIMITS.memoryList.default, TOOL_LIMITS.memoryList.max),
  };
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

export interface MemorySearchSuccess {
  ok: true;
  mode: 'search' | 'recent';
  /** 去掉首尾空白之后的查询 */
  query: string;
  hits: MemoryHit[];
}

export type MemorySearchResult = { ok: false; reason: 'QUERY_REQUIRED' } | MemorySearchSuccess;

/** 混合关键词与语义检索记忆；查询为空时列出最近的记忆（emptyQuery: 'recent'）就不会失败 */
export async function searchMemories(
  bookId: string,
  rawQuery: unknown,
  options: MemorySearchOptions & { emptyQuery: 'recent' },
): Promise<MemorySearchSuccess>;
export async function searchMemories(
  bookId: string,
  rawQuery: unknown,
  options: MemorySearchOptions,
): Promise<MemorySearchResult>;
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
    hits: scored.map(({ memory, breakdown, rerankScore }) => ({
      memory,
      score: rerankScore ?? breakdown.total,
    })),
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
    const memories = await MemoryService.searchMemories(bookId, keywords.join(' '), language, {
      rerank: false,
    });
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

export interface MemoryImportResult {
  added: number;
  updated: number;
  /** 没有导入的条数：不是对象，或内容、摘要为空 */
  skipped: number;
}

/**
 * 把一批导出的记忆导入一本书：内容与摘要按单条保存的规则校验（都必须有内容，去掉首尾空白），
 * 不合格的条目跳过并计数；内容与已有记忆相同的更新它的摘要，其余新增。
 * 文件里重复的内容只留一条，后面的覆盖前面的摘要。
 */
export async function importMemories(
  bookId: string,
  entries: readonly unknown[],
): Promise<MemoryImportResult> {
  const idByContent = new Map<string, string>();
  for (const memory of await MemoryService.getAllMemories(bookId)) {
    const content = memory.content.trim();
    if (!idByContent.has(content)) idByContent.set(content, memory.id);
  }
  const result: MemoryImportResult = { added: 0, updated: 0, skipped: 0 };
  for (const entry of entries) {
    const fields = parseMemoryFields(
      entry && typeof entry === 'object' ? (entry as MemorySaveInput) : {},
    );
    if (!fields.ok) {
      result.skipped++;
      continue;
    }
    const existingId = idByContent.get(fields.content);
    if (existingId) {
      await MemoryService.updateMemory(bookId, existingId, fields.content, fields.summary);
      result.updated++;
    } else {
      const created = await MemoryService.createMemory(bookId, fields.content, fields.summary);
      idByContent.set(fields.content, created.id);
      result.added++;
    }
  }
  return result;
}
