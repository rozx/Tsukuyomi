import { isLocalEmbeddingAvailable } from '../tooling/tool-availability';
import type { AppLocale } from 'src/models/locale';
import { agentText } from 'src/i18n/translate';
import { getNameTranslation } from 'src/services/localization/selection';
import type { CharacterSetting, Terminology, ScoreBreakdown, Chapter } from 'src/models/novel';
import { MemoryService } from 'src/services/memory-service';
import type { Memory } from 'src/models/memory';
import {
  scoreMemoriesBatch,
  selectByBudget,
  selectMemoriesWithinBudget,
  DEFAULT_CHAR_BUDGET,
  HARD_ITEM_CAP,
  DEFAULT_MIN_SCORE,
  type ScoredMemory,
} from 'src/services/memory-scoring';
import { EmbeddingService } from 'src/services/embedding-service';
import { useCloudSyncStore } from 'src/stores/cloud-sync';
import { useSettingsStore } from 'src/stores/settings';
import { splitTextForRecallQuery } from 'src/utils/embedding-text-segments';
import type { RecallEntity } from 'src/services/memory-evidence';
import { MEMORY_EMBEDDING_VERSION } from 'src/utils/memory-embedding-lookup';

function getUnlockedCloudSyncStore(): ReturnType<typeof useCloudSyncStore> | null {
  try {
    const store = useCloudSyncStore();
    return store.isUnlocked ? store : null;
  } catch {
    return null;
  }
}

/**
 * 翻译基底 · 一块原文带出哪些记忆。站内翻译的自动注入、界面上的预览、外部 Agent 的翻译块
 * 用的是这同一个选取入口（selectRelevantMemoriesForChunk），保证三处看到的是同一批记忆。
 *
 * 字符预算按站内提示词里的写法计费（小节标题 + 每条一行），所以这几个格式函数也在这里。
 */

/** 记忆在提示词里的小节标题：字符预算要扣掉它 */
function memoryContextPrefix(): string {
  return (
    '\n\n' +
    agentText('aiContext.heading', {
      label: agentText('aiContext.memories'),
    }) +
    '\n'
  );
}

function formatMemoryLine(memory: Memory): string {
  return `  - [${memory.id}] ${memory.summary}`;
}

function memoryContextCost(memory: Memory): number {
  return formatMemoryLine(memory).length + 1;
}

function memoryContentBudget(charBudget: number): number {
  // 每条按尾随换行计费，实际 join 最后一条没有换行，补回一个字符。
  return Math.max(0, charBudget - memoryContextPrefix().length + 1);
}

function budgetFallbackMemories(memories: Memory[]): Memory[] {
  return selectMemoriesWithinBudget(
    memories,
    memoryContentBudget(readMemoryInjectionBudget().charBudget),
    HARD_ITEM_CAP,
    memoryContextCost,
  );
}

/**
 * 相关性打分用不了时的兜底：按最近访问取 count 条记忆（读取不算一次访问），装进字符预算。
 * selectRelevantMemoriesForChunk 自己的兜底与站内翻译注入的兜底都是它。
 */
export async function selectRecentMemoriesWithinBudget(
  bookId: string,
  count: number,
): Promise<Memory[]> {
  const cloudStore = getUnlockedCloudSyncStore();
  if (cloudStore) {
    await cloudStore.ensureBookMemoriesHydrated(bookId);
  }
  return budgetFallbackMemories(
    await MemoryService.getRecentMemories(bookId, count, 'lastAccessedAt', false),
  );
}

export function formatMemoryContext(memories: Memory[]): string {
  return memories.length ? memoryContextPrefix() + memories.map(formatMemoryLine).join('\n') : '';
}

// ============================================================================
// 混合相关性打分路径 — 任务级 chunk embedding 缓存 + 选中记忆的 breakdown 旁路
// ============================================================================

/**
 * 查询向量统一由 EmbeddingService 缓存，自动注入、工具查询与预览共享分段结果。
 * 此入口用于显式清理查询缓存和生产评分旁路。
 */
const MEMORY_QUERY_EMBED_BATCH_SIZE = 8;

export function clearChunkEmbeddingCache(): void {
  EmbeddingService.clearQueryCache();
  lastScoreBreakdownsByBook.clear();
}

/**
 * 最近一次打分得到的 breakdown 列表(按 bookId 索引)。
 * translation-service 在分块构造 Translation 时可从此读取,不影响其他调用方。
 * 采用"最后写入覆盖"语义,因为同一时刻一个 bookId 只有一个任务在跑。
 */
const lastScoreBreakdownsByBook = new Map<string, Record<string, ScoreBreakdown>>();

export function getLastScoreBreakdowns(bookId: string): Record<string, ScoreBreakdown> | undefined {
  return lastScoreBreakdownsByBook.get(bookId);
}

/** 实际注入入口发布这次选中记忆的打分明细（预览不发布） */
export function publishLastScoreBreakdowns(
  bookId: string,
  breakdowns: Record<string, ScoreBreakdown>,
): void {
  lastScoreBreakdownsByBook.set(bookId, breakdowns);
}

export function clearLastScoreBreakdowns(bookId?: string): void {
  if (bookId) {
    lastScoreBreakdownsByBook.delete(bookId);
  } else {
    lastScoreBreakdownsByBook.clear();
  }
}

/**
 * 尝试计算查询文本的分段语义向量：切成召回用的小段分别编码。
 * - 语义检索未启用 / service 未就绪 → 返回空数组(调用方只按字面证据打分)
 * - 命中缓存直接返回
 */
async function computeChunkEmbeddings(chunkText: string): Promise<Float32Array[]> {
  // 读取用户设置
  let enableSemantic = true;
  try {
    const settings = useSettingsStore();
    enableSemantic =
      isLocalEmbeddingAvailable() && settings.settings.memoryInjection?.enableSemantic !== false;
  } catch {
    enableSemantic = false;
  }
  if (!enableSemantic) return [];
  if (!EmbeddingService.isReady()) return [];

  try {
    const segments = [...new Set(splitTextForRecallQuery(chunkText))];
    const vectors: Float32Array[] = [];
    for (let index = 0; index < segments.length; index += MEMORY_QUERY_EMBED_BATCH_SIZE) {
      const batch = segments.slice(index, index + MEMORY_QUERY_EMBED_BATCH_SIZE);
      const batchVectors = await EmbeddingService.embedBatch(batch, 'query');
      for (const vector of batchVectors) {
        if (vector) vectors.push(vector);
      }
    }
    return vectors;
  } catch (error) {
    console.warn('[context-builder] 计算 chunk embeddings 失败:', error);
    return [];
  }
}

/**
 * 选择结果:UI 预览(`refreshReferencedMemories`)和翻译注入(`getRelatedMemoriesForChunk`)
 * 共享此结构,保证两边显示/注入的记忆集合严格一致。
 */
export interface SelectedMemories {
  memories: Memory[];
  breakdowns: Record<string, ScoreBreakdown>;
  fromFallback: boolean;
  totalMemoryCount: number;
}

/**
 * 构建章节级查询上下文。原文和已有译文都会送入 embedding 模型，以增强跨语言标题语义；
 * 同一文本也作为低权重关键词辅助信号，但在语义模式下不能单独触发召回。
 */
export function buildChapterSemanticQuery(
  chapter: Chapter | undefined,
  targetLanguage: AppLocale = 'zh-CN',
): string | undefined {
  if (!chapter?.title) return undefined;
  if (typeof chapter.title === 'string') return chapter.title.trim() || undefined;

  const titles = [
    chapter.title.original,
    getNameTranslation(chapter.title, targetLanguage)?.translation,
  ]
    .map((title) => title?.trim())
    .filter((title): title is string => Boolean(title));
  const uniqueTitles = [...new Set(titles)];
  return uniqueTitles.length > 0 ? uniqueTitles.join('\n') : undefined;
}

/**
 * 本块命中的术语与角色，整理成打分用的条目：原名加上译名、别名及别名的译名。
 * 同一个条目的各种写法算一次命中，不重复计分。
 */
function buildChunkEntities(
  terms: Terminology[] | undefined,
  characters: CharacterSetting[] | undefined,
  targetLanguage: AppLocale,
): RecallEntity[] {
  const translationOf = (
    entity: Terminology | CharacterSetting | CharacterSetting['aliases'][number],
  ) => getNameTranslation(entity, targetLanguage)?.translation;
  const toEntity = (name: string, alternates: Array<string | undefined>): RecallEntity => ({
    name,
    alternates: alternates.filter((form): form is string => Boolean(form)),
  });
  const out: RecallEntity[] = [];
  for (const term of terms ?? []) {
    if (term.name) out.push(toEntity(term.name, [translationOf(term)]));
  }
  for (const character of characters ?? []) {
    if (!character.name) continue;
    const aliases = character.aliases ?? [];
    out.push(
      toEntity(character.name, [
        translationOf(character),
        ...aliases.flatMap((alias) => [alias.name, translationOf(alias)]),
      ]),
    );
  }
  return out;
}

function readMemoryInjectionBudget(): { charBudget: number; minScore: number } {
  let charBudget = DEFAULT_CHAR_BUDGET;
  let minScore = DEFAULT_MIN_SCORE;
  try {
    const settings = useSettingsStore();
    const cfg = settings.settings?.memoryInjection;
    if (cfg?.charBudget && cfg.charBudget > 0) charBudget = cfg.charBudget;
    if (typeof cfg?.minScoreThreshold === 'number') minScore = cfg.minScoreThreshold;
  } catch {
    /* 保持默认 */
  }
  return { charBudget, minScore };
}

function collectBreakdownsForMemories(
  memories: Memory[],
  scored: ScoredMemory[],
): Record<string, ScoreBreakdown> {
  const breakdowns: Record<string, ScoreBreakdown> = {};
  const scoredById = new Map(scored.map((s) => [s.memory.id, s.breakdown]));
  for (const mem of memories) {
    const bd = scoredById.get(mem.id);
    if (bd) breakdowns[mem.id] = bd;
  }
  return breakdowns;
}

/**
 * 核心打分 + 选择逻辑(不负责格式化)。
 *
 * 1. 拉全量记忆(60s TTL 缓存)
 * 2. 本块命中的术语与角色整理成条目(字面证据)，原文切成小段计算语义向量(语义证据)
 * 3. 批量打分 → 相关度阈值 → 条数上限 → 字符预算填充
 * 4. 严格返回通过相关性门槛的记忆；不按访问时间凑数
 *
 * 纯选择入口；生产评分旁路仅由实际注入入口发布，预览不修改执行数据。
 */
async function selectMemoriesByScore(
  bookId: string,
  chunkText: string,
  existingTerms?: Terminology[],
  existingCharacters?: CharacterSetting[],
  semanticQueryContext?: string,
  targetLanguage: AppLocale = 'zh-CN',
): Promise<SelectedMemories> {
  const empty: SelectedMemories = {
    memories: [],
    breakdowns: {},
    fromFallback: false,
    totalMemoryCount: 0,
  };
  if (!bookId || !chunkText) return empty;

  const chunkEntities = buildChunkEntities(existingTerms, existingCharacters, targetLanguage);
  const cloudStore = getUnlockedCloudSyncStore();
  if (cloudStore) {
    await cloudStore.ensureBookMemoriesHydrated(bookId);
  }
  const allMemories = await MemoryService.getAllBookMemories(bookId);
  if (allMemories.length === 0) return empty;
  const semanticContextEmbeddings = semanticQueryContext?.trim()
    ? await computeChunkEmbeddings(semanticQueryContext)
    : [];
  const contentEmbeddings = await computeChunkEmbeddings(chunkText);
  const chunkEmbeddings = [...semanticContextEmbeddings, ...contentEmbeddings];
  const scored: ScoredMemory[] = scoreMemoriesBatch(allMemories, {
    chunkEntities,
    rawQuery: semanticQueryContext,
    chunkText,
    chunkEmbeddings: chunkEmbeddings.length > 0 ? chunkEmbeddings : undefined,
    now: Date.now(),
    expectedModelVersion: chunkEmbeddings.length > 0 ? MEMORY_EMBEDDING_VERSION : undefined,
  });

  const { charBudget, minScore } = readMemoryInjectionBudget();
  const memories = selectByBudget(
    scored,
    memoryContentBudget(charBudget),
    HARD_ITEM_CAP,
    minScore,
    undefined,
    memoryContextCost,
  );
  const breakdowns = collectBreakdownsForMemories(memories, scored);

  return {
    memories,
    breakdowns,
    fromFallback: false,
    totalMemoryCount: allMemories.length,
  };
}

/** 预览与实际注入共用的只读选择入口，评分失败统一回退最近记忆。 */
export async function selectRelevantMemoriesForChunk(
  bookId: string,
  chunkText: string,
  existingTerms?: Terminology[],
  existingCharacters?: CharacterSetting[],
  semanticQueryContext?: string,
  targetLanguage: AppLocale = 'zh-CN',
): Promise<SelectedMemories> {
  try {
    return await selectMemoriesByScore(
      bookId,
      chunkText,
      existingTerms,
      existingCharacters,
      semanticQueryContext,
      targetLanguage,
    );
  } catch (error) {
    console.warn('[chunk-memories] 混合相关性打分失败,退回最近记忆:', error);
    const memories = await selectRecentMemoriesWithinBudget(bookId, 15);
    return { memories, breakdowns: {}, fromFallback: true, totalMemoryCount: memories.length };
  }
}
