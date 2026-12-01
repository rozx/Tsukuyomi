import type { AppLocale } from 'src/models/locale';
import { agentText } from 'src/i18n/translate';
import { getNameTranslation } from 'src/services/localization/selection';
import type {
  Paragraph,
  CharacterSetting,
  Terminology,
  ScoreBreakdown,
  Novel,
  Chapter,
} from 'src/models/novel';
import { getSelectedTranslation } from 'src/utils/text-utils';
import { ChapterContentService } from 'src/services/chapter-content-service';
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
import { useSettingsStore } from 'src/stores/settings';
import { type TaskType, MAX_DESC_LEN } from './task-types';
import { taskPromptLabel } from '../prompts/runner';
import type { ExecutionLanguages } from 'src/models/locale';
import { captureExecutionLanguages } from './execution-languages';
import { getPostToolCallReminder } from './todo-helper';
import { getCurrentStatusInfo } from '../prompts/common';
import { useBooksStore } from 'src/stores/books';
import {
  findNearTermsInText,
  findUniqueCharactersInText,
  findUniqueTermsInText,
  type NearNameMatch,
} from 'src/utils/text-matcher';
import {
  collectChapterOpening,
  collectChunkBriefing,
  type ChunkBriefing,
} from 'src/services/library-query/chunk-briefing';
import {
  chunkReferenceNote,
  type ChunkReferenceId,
} from 'src/services/library-query/chunk-reference-notes';
import type { TranslationStyleHints } from 'src/services/library-query/translation-style';
import { splitTextForRecallQuery } from 'src/utils/embedding-text-segments';
import type { RecallEntity } from 'src/services/memory-evidence';
import { MEMORY_EMBEDDING_VERSION } from 'src/utils/memory-embedding-lookup';
import { isLocalEmbeddingEffectivelyEnabled } from 'src/utils/local-embedding';

/**
 * 获取章节第一个“非空”段落的 ID（用于判断任务是否从章节中间开始）
 * - “非空”定义：text.trim().length > 0
 * - 若无法获取（无 chapterId / 加载失败 / 无非空段落）则返回 undefined
 */
export async function getChapterFirstNonEmptyParagraphId(
  chapterId?: string,
  logLabel = 'AITaskHelper',
): Promise<string | undefined> {
  if (!chapterId) return undefined;
  try {
    const chapterContent = await ChapterContentService.loadChapterContent(chapterId);
    return chapterContent?.find((p) => !!p?.text?.trim())?.id;
  } catch (e) {
    console.warn(
      `[${logLabel}] ⚠️ 无法获取章节首段信息（chapterId: ${chapterId}）`,
      e instanceof Error ? e.message : e,
    );
    return undefined;
  }
}

/**
 * 判断当前 chunk 是否存在“前文段落”（即起始段落不是章节第一个非空段落）
 */
export function getHasPreviousParagraphs(
  chapterFirstNonEmptyParagraphId?: string,
  firstParagraphId?: string,
): boolean {
  return (
    !!chapterFirstNonEmptyParagraphId &&
    !!firstParagraphId &&
    firstParagraphId !== chapterFirstNonEmptyParagraphId
  );
}

/**
 * 构建维护提醒（用于每个文本块）- 精简版
 */
export function buildMaintenanceReminder(taskType: TaskType): string {
  return agentText(
    taskType === 'translation' ? 'aiContext.maintenance' : 'aiContext.changedMaintenance',
  );
}

/**
 * 构建章节上下文信息（用于系统提示词）
 * @param chapterId 章节 ID（可选）
 * @param chapterTitle 章节标题（可选）
 * @returns 格式化的章节上下文字符串，如果都没有则返回空字符串
 */
export function buildChapterContextSection(chapterId?: string, chapterTitle?: string): string {
  const parts: string[] = [];
  if (chapterId) {
    parts.push(agentText('aiContext.chapterId') + ': ' + chapterId);
  }
  if (chapterTitle) {
    parts.push(agentText('aiContext.chapterTitle') + ': ' + chapterTitle);
  }
  return parts.length > 0
    ? '\n\n[' + agentText('aiContext.chapter') + ']\n' + parts.join('\n') + '\n'
    : '';
}

/**
 * 构建前一个章节的上下文信息(仅标题,保持时序感知)。
 * 章节摘要字段已移除,AI 如需前一章具体内容可调用 `query_chapter` / `get_chapter_info`。
 * @param title 前一章节标题
 * @returns 格式化的前文信息,无 title 时返回空字符串
 */
export function buildPreviousChapterSection(
  title?: string,
  continuity?: PreviousChapterContinuity,
): string {
  if (!title) return '';
  const lines = [agentText('aiContext.previousTitle') + ': ' + title];
  const titleLines = (id: ChunkReferenceId, titles: PreviousChapterContinuity['recentTitles']) => {
    if (titles.length === 0) return;
    lines.push(chunkReferenceNote(id) + ':');
    for (const entry of titles) lines.push('  - ' + entry.original + ' → ' + entry.translation);
  };
  if (continuity) {
    titleLines('recentTitles', continuity.recentTitles);
    titleLines('similarTitles', continuity.similarTitles);
    if (continuity.tail.length > 0) {
      lines.push(chunkReferenceNote('previousTail') + ':');
      for (const paragraph of continuity.tail) {
        lines.push(
          '  ' + agentText('aiContext.original') + ': ' + paragraph.original,
          '  ' + agentText('aiContext.translation') + ': ' + paragraph.translation,
        );
      }
    }
    if (continuity.styleHints) {
      lines.push(
        chunkReferenceNote('styleHints') + ':',
        '  ' + JSON.stringify(continuity.styleHints),
      );
    }
  }
  return '\n\n[' + agentText('aiContext.previous') + ']\n' + lines.join('\n') + '\n';
}

/**
 * 与上一章的衔接：开译一章的参考（翻译基底的 ChapterOpening）里站内提示词用到的部分。
 * 各项的含义见 library-query/chunk-briefing。
 */
export interface PreviousChapterContinuity {
  recentTitles: Array<{ original: string; translation: string }>;
  similarTitles: Array<{ original: string; translation: string }>;
  tail: Array<{ original: string; translation: string }>;
  styleHints: TranslationStyleHints | null;
}

/** 前一章节 section 里带上多少段上一章末尾的已译段落 */
const PREVIOUS_CHAPTER_TAIL_COUNT = 3;

/**
 * 读取与上一章的衔接，供前一章节 section 使用。数据取自翻译基底
 * （library-query/chunk-briefing 的 collectChapterOpening），与外部 Agent 翻译块第一块给的是同一份。
 */
export async function loadPreviousChapterContinuity(
  book: Novel,
  chapterId: string,
  targetLanguage: AppLocale,
): Promise<PreviousChapterContinuity> {
  const chapter = findChapterInBook(book, chapterId);
  if (!chapter) return { recentTitles: [], similarTitles: [], tail: [], styleHints: null };
  const opening = await collectChapterOpening({
    book,
    chapter,
    chapterParagraphs: await loadChapterParagraphs(chapter),
    language: targetLanguage,
    tailCount: PREVIOUS_CHAPTER_TAIL_COUNT,
  });
  const titlePair = (title: { original: string; translation: string }) => ({
    original: title.original,
    translation: title.translation,
  });
  return {
    recentTitles: opening.recentTitles.map(titlePair),
    similarTitles: opening.similarTitles.map(titlePair),
    tail: (opening.previousTail?.paragraphs ?? []).map(titlePair),
    styleHints: opening.styleHints,
  };
}

/** 章节的全部段落：已在内存里的直接用，否则从存储读取 */
async function loadChapterParagraphs(chapter: Chapter): Promise<Paragraph[]> {
  return chapter.content ?? (await ChapterContentService.loadChapterContent(chapter.id)) ?? [];
}

/**
 * 构建书籍上下文信息（用于系统提示词）
 * - 翻译相关任务：提供书名、简介、标签，帮助模型统一风格与用词
 */
export function buildBookContextSectionFromBook(book: {
  title?: string | undefined;
  description?: string | undefined;
  tags?: string[] | undefined;
  skipAskUser?: boolean | undefined;
}): string {
  const title = typeof book.title === 'string' ? book.title.trim() : '';
  const description = typeof book.description === 'string' ? book.description.trim() : '';
  const tags = Array.isArray(book.tags)
    ? book.tags.filter((t) => typeof t === 'string' && t.trim())
    : [];
  const skipAskUser = !!book.skipAskUser;

  // 如果都没有，返回空字符串
  if (!title && !description && tags.length === 0 && !skipAskUser) {
    return '';
  }

  // 简介可能很长，做一个保守截断（避免提示词过长）
  const normalizedDesc =
    description.length > MAX_DESC_LEN
      ? description.slice(0, MAX_DESC_LEN) + agentText('aiContext.truncated')
      : description;

  const parts: string[] = [];
  if (title) {
    parts.push(agentText('aiContext.title') + ': ' + title);
  }
  if (normalizedDesc) {
    parts.push(agentText('aiContext.description') + ': ' + normalizedDesc);
  }
  if (tags.length > 0) {
    parts.push(agentText('aiContext.tags') + ': ' + tags.join('、'));
  }
  if (skipAskUser) {
    parts.push(agentText('aiContext.skipAsk'));
  }

  return (
    '\n\n' +
    agentText('aiContext.heading', {
      label: agentText('aiContext.book'),
    }) +
    '\n' +
    parts.join('\n') +
    '\n'
  );
}

/**
 * 获取书籍上下文信息（从 store 获取；必要时回退到 BookService）
 * @param bookId 书籍 ID
 */
export async function buildBookContextSection(bookId?: string): Promise<string> {
  if (!bookId) return '';

  try {
    const { GlobalConfig } = await import('src/services/global-config-cache');
    const source = await GlobalConfig.getBookContextSource(bookId);
    if (source) {
      return buildBookContextSectionFromBook(source);
    }
  } catch (e) {
    console.warn(
      `[buildBookContextSection] ⚠️ 获取书籍上下文失败（书籍ID: ${bookId}）`,
      e instanceof Error ? e.message : e,
    );
  }

  return '';
}

/**
 * 获取书籍级配置：是否跳过 ask_user（优先 store，必要时回退 BookService）
 */
export async function isSkipAskUserEnabled(bookId?: string): Promise<boolean> {
  if (!bookId) return false;

  try {
    const { GlobalConfig } = await import('src/services/global-config-cache');
    return await GlobalConfig.isSkipAskUserEnabledForBook(bookId);
  } catch (e) {
    console.warn(
      `[isSkipAskUserEnabled] ⚠️ 获取书籍设置失败（书籍ID: ${bookId}）`,
      e instanceof Error ? e.message : e,
    );
    return false;
  }
}

/**
 * 获取书籍级配置：是否启用原文校验（original_text_prefix 校验）
 * - true: 启用校验
 * - false/undefined: 禁用校验（默认）
 */
export function isOriginalTextValidationEnabled(bookId?: string): boolean {
  if (!bookId) return false;

  try {
    const booksStore = useBooksStore();
    const book = booksStore.getBookById(bookId);
    return book?.enableOriginalTextValidation === true;
  } catch (e) {
    console.warn(
      `[isOriginalTextValidationEnabled] ⚠️ 获取书籍设置失败（书籍ID: ${bookId}）`,
      e instanceof Error ? e.message : e,
    );
    return false;
  }
}

/**
 * 构建输出内容后的后续操作提示 - 精简版
 */
export function buildPostOutputPrompt(_taskType: TaskType, taskId?: string): string {
  const reminder = taskId ? getPostToolCallReminder(undefined, taskId) : '';
  return agentText('aiWorkflow.postOutput', { reminder });
}

/**
 * 遗留 LRU 实现:纯粹的"最近访问时间"兜底。
 * 保留作为新打分路径出错或无可用数据时的 fallback。
 */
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

function formatMemoryContext(memories: Memory[]): string {
  return memories.length ? memoryContextPrefix() + memories.map(formatMemoryLine).join('\n') : '';
}

export async function getRelatedMemoriesForChunkLegacy(
  bookId: string,
  chunkText: string,
  maxMemories: number = 15,
): Promise<string> {
  if (!bookId || !chunkText) return '';
  try {
    const recentMemories = await MemoryService.getRecentMemories(
      bookId,
      maxMemories,
      'lastAccessedAt',
      false,
    );
    if (recentMemories.length === 0) return '';
    return formatMemoryContext(budgetFallbackMemories(recentMemories));
  } catch (error) {
    console.warn('Failed to get related memories (legacy fallback):', error);
    return '';
  }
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
      isLocalEmbeddingEffectivelyEnabled(settings.settings.enableLocalEmbedding) &&
      settings.settings.memoryInjection?.enableSemantic !== false;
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
    console.warn('[context-builder] 混合相关性打分失败,退回最近记忆:', error);
    const memories = budgetFallbackMemories(
      await MemoryService.getRecentMemories(bookId, 15, 'lastAccessedAt', false),
    );
    return { memories, breakdowns: {}, fromFallback: true, totalMemoryCount: memories.length };
  }
}

/**
 * 获取与 chunk 相关的记忆 — 格式化为 AI prompt 注入字符串。
 * 与 UI 预览共享 `selectRelevantMemoriesForChunk`,保证"注入内容 = 预览内容"。
 *
 * @returns 格式化字符串,形如 `\n\n【相关记忆】\n  - [id] summary\n  - [id] summary`
 */
export async function getRelatedMemoriesForChunk(
  bookId: string,
  chunkText: string,
  _maxMemories: number = 15,
  _chapterId?: string,
  existingTerms?: Terminology[],
  existingCharacters?: CharacterSetting[],
  semanticQueryContext?: string,
  targetLanguage: AppLocale = 'zh-CN',
): Promise<string> {
  if (!bookId || !chunkText) return '';

  try {
    const { memories, breakdowns, fromFallback, totalMemoryCount } =
      await selectRelevantMemoriesForChunk(
        bookId,
        chunkText,
        existingTerms,
        existingCharacters,
        semanticQueryContext,
        targetLanguage,
      );

    lastScoreBreakdownsByBook.set(bookId, breakdowns);
    if (memories.length === 0) return '';

    const logLines = memories.map((m) => {
      const bd = breakdowns[m.id];
      const score = bd ? bd.total.toFixed(2) : '?';
      const details = bd
        ? `sem=${bd.semantic.toFixed(2)} kw=${bd.keyword.toFixed(2)} rec=${bd.recency.toFixed(2)}`
        : 'fallback';
      return `  ${m.id} [${score}] (${details}) ${m.summary.slice(0, 40)}`;
    });
    console.debug(
      `[context-builder] 注入 ${memories.length}/${totalMemoryCount} 条记忆${fromFallback ? ' (LRU 兜底)' : ''}:\n${logLines.join('\n')}`,
    );

    return formatMemoryContext(memories);
  } catch (error) {
    lastScoreBreakdownsByBook.set(bookId, {});
    console.warn('[context-builder] 混合相关性打分失败,退回 legacy LRU:', error);
    return getRelatedMemoriesForChunkLegacy(bookId, chunkText, 15);
  }
}

/**
 * 构建当前 chunk 中出现的术语片段
 */
function buildChunkTermsSection(terms: Terminology[], languages: ExecutionLanguages): string {
  if (terms.length === 0) return '';
  const termList = terms
    .map(
      (term) =>
        term.name + ' → ' + (getNameTranslation(term, languages.targetLanguage)?.translation ?? ''),
    )
    .join('、');
  return '**' + agentText('aiContext.terms') + '**: ' + termList;
}

function buildChunkCharactersSection(
  characters: CharacterSetting[],
  languages: ExecutionLanguages,
): string {
  if (characters.length === 0) return '';
  const details = characters.map(
    (character) => '  - ' + formatCharacterDetail(character, languages),
  );
  return '**' + agentText('aiContext.characters') + '**:\n' + details.join('\n');
}

/** 近似匹配到的条目：「原文写法 ≈ 名称 → 译名」 */
function formatNearMatch(
  match: NearNameMatch<Terminology | CharacterSetting>,
  languages: ExecutionLanguages,
): string {
  const translation = getNameTranslation(match.item, languages.targetLanguage)?.translation ?? '';
  return `${match.matchedText} ≈ ${match.item.name} → ${translation}`;
}

/**
 * 原文写法与术语 / 角色名接近但不完全相同的条目（错字、同音异写）。
 * 精确匹配找不到它们；单独列为「可能相关」，由模型自行确认是否同一个词。
 */
function buildNearMatchSection(
  noteId: 'possibleTerms' | 'possibleCharacters',
  matches: ReadonlyArray<NearNameMatch<Terminology | CharacterSetting>>,
  languages: ExecutionLanguages,
): string {
  if (matches.length === 0) return '';
  const list = matches.map((match) => formatNearMatch(match, languages)).join('、');
  return '**' + chunkReferenceNote(noteId) + '**: ' + list;
}

/**
 * 只靠与别的角色共用的写法（同姓、相同的称呼）带出的角色：在场与否并不确定，
 * 只给名称、译名与命中的写法，不带设定说明。
 */
function buildAmbiguousCharactersSection(
  entities: ChunkBriefing['entities'],
  languages: ExecutionLanguages,
): string {
  const list = entities.characters.flatMap((character) => {
    const sharedNames = entities.sharedNameOnly.get(character.id);
    if (!sharedNames) return [];
    const translation = getNameTranslation(character, languages.targetLanguage)?.translation ?? '';
    return [`${character.name} → ${translation}（${sharedNames.join('、')}）`];
  });
  return list.length > 0
    ? '**' + chunkReferenceNote('ambiguousCharacters') + '**: ' + list.join('、')
    : '';
}

/** 本块里与前文同文的段落和当时的译法 */
function buildRepeatedPassagesSection(passages: ChunkBriefing['repeatedPassages']): string {
  if (passages.length === 0) return '';
  const lines = passages.map(
    (passage) => `  - [ID: ${passage.paragraphId}] ${passage.translation}`,
  );
  return '\n\n**' + chunkReferenceNote('repeatedPassages') + '**:\n' + lines.join('\n') + '\n';
}

/** 这一块在哪一章、是哪些段落；章节或段落找不到时为 undefined */
async function locateChunk(
  book: Novel,
  chapterId: string | undefined,
  paragraphIds: readonly string[] | undefined,
) {
  const chapter = chapterId ? findChapterInBook(book, chapterId) : undefined;
  if (!chapter || !paragraphIds || paragraphIds.length === 0) return undefined;
  const chapterParagraphs = await loadChapterParagraphs(chapter);
  const wanted = new Set(paragraphIds);
  const targets = chapterParagraphs.filter((paragraph) => wanted.has(paragraph.id));
  return targets.length > 0 ? { chapter, chapterParagraphs, targets } : undefined;
}

/**
 * 提取当前 chunk 中出现的术语 / 角色 / 相关记忆，拼接为上下文字符串
 * 注意：每次调用都从 store 重新获取书籍数据，确保包含前一个 chunk 中创建/更新的术语和角色
 */
async function buildCurrentChunkContext(
  bookId: string | undefined,
  chunkText: string,
  chapterId?: string,
  languages: ExecutionLanguages = captureExecutionLanguages('zh-CN'),
  paragraphIds?: readonly string[],
): Promise<string> {
  if (!bookId || !chunkText) return '';

  const booksStore = useBooksStore();
  const book = booksStore.getBookById(bookId);
  if (!book) return '';

  // 参考项取自翻译基底，与外部 Agent 的翻译块是同一份（library-query/chunk-briefing）
  const location = await locateChunk(book, chapterId, paragraphIds);
  const { entities, repeatedPassages } = await collectChunkBriefing({
    book,
    language: languages.targetLanguage,
    chunkText,
    ...(location ? { location } : {}),
  });
  const { terms, characters, nearTerms, nearCharacters, sharedNameOnly } = entities;
  const chapter = location?.chapter ?? (chapterId ? findChapterInBook(book, chapterId) : undefined);
  const semanticQueryContext = buildChapterSemanticQuery(chapter, languages.targetLanguage);

  const contextParts = [
    buildChunkTermsSection(terms, languages),
    buildChunkCharactersSection(
      characters.filter((character) => !sharedNameOnly.has(character.id)),
      languages,
    ),
    buildAmbiguousCharactersSection(entities, languages),
    buildNearMatchSection('possibleTerms', nearTerms, languages),
    buildNearMatchSection('possibleCharacters', nearCharacters, languages),
  ].filter(Boolean);

  let currentChunkContext = '';
  if (contextParts.length > 0) {
    currentChunkContext =
      '\n\n' +
      agentText('aiContext.heading', {
        label: agentText('aiContext.entities'),
      }) +
      '\n' +
      contextParts.join('\n') +
      '\n' +
      agentText('aiContext.fresh') +
      '\n';
  }

  currentChunkContext += buildRepeatedPassagesSection(repeatedPassages);

  // 获取相关记忆（传入已提取的 terms 和 characters，避免重复计算）
  const memoryContext = await getRelatedMemoriesForChunk(
    bookId,
    chunkText,
    10,
    chapterId,
    terms,
    characters,
    semanticQueryContext,
    languages.targetLanguage,
  );
  if (memoryContext) {
    currentChunkContext += memoryContext;
  }

  return currentChunkContext;
}

/**
 * 起始段落位置提示：当任务从章节中间开始时，提醒 AI 可用工具取前文
 */
function buildStartContextHint(
  hasPreviousParagraphs: boolean | undefined,
  firstParagraphId: string | undefined,
  taskLabel: string,
): string {
  if (hasPreviousParagraphs !== true || !firstParagraphId) return '';
  return '\n\n' + agentText('aiContext.start', { id: firstParagraphId, task: taskLabel }) + '\n';
}

interface FirstChunkPromptParams {
  taskType: TaskType;
  taskLabel: string;
  chunkIndex: number;
  totalChunks: number;
  chapterTitle: string | undefined;
  currentChunkContext: string;
  startContextHint: string;
  chunkText: string;
  paragraphCountNote: string;
  maintenanceReminder: string;
  contextToolsReminder: string;
}

function buildFirstChunkPrompt(p: FirstChunkPromptParams): string {
  return agentText('aiContext.first', {
    task: p.taskLabel,
    status: getCurrentStatusInfo(p.taskType, 'planning', false),
    title:
      p.chapterTitle && p.taskType === 'translation'
        ? agentText('aiContext.titleInstruction', { title: p.chapterTitle })
        : '',
    context: p.currentChunkContext,
    start: p.startContextHint,
    index: p.chunkIndex + 1,
    total: p.totalChunks,
    count: p.paragraphCountNote,
    text: p.chunkText,
    maintenance: p.maintenanceReminder,
    reminder: p.contextToolsReminder,
  });
}

type SubsequentChunkPromptParams = Omit<
  FirstChunkPromptParams,
  'chapterTitle' | 'contextToolsReminder'
>;

function buildSubsequentChunkPrompt(p: SubsequentChunkPromptParams): string {
  return agentText('aiContext.subsequent', {
    task: p.taskLabel,
    index: p.chunkIndex + 1,
    total: p.totalChunks,
    context: p.currentChunkContext,
    start: p.startContextHint,
    status: getCurrentStatusInfo(p.taskType, 'planning', true),
    reference: p.currentChunkContext ? agentText('aiContext.reference') : '',
    count: p.paragraphCountNote,
    text: p.chunkText,
    maintenance: p.maintenanceReminder,
  });
}

/**
 * 构建独立的 chunk 提示（避免 max token 问题）
 * 每个 chunk 独立，提醒 AI 使用工具获取上下文
 * @param taskType 任务类型
 * @param chunkIndex 当前 chunk 索引（从 0 开始）
 * @param totalChunks 总 chunk 数
 * @param chunkText chunk 文本内容
 * @param paragraphCountNote 段落数量提示
 * @param maintenanceReminder 维护提醒
 * @param chapterId 章节 ID（可选）
 * @param chapterTitle 章节标题（可选，仅第一个 chunk）
 * @param bookId 书籍 ID（可选，用于提取当前 chunk 中的术语和角色）
 * @param hasPreviousParagraphs 当前 chunk 的起始段落之前是否还有本章节的段落（可选）
 * @param firstParagraphId 当前 chunk 的第一个段落 ID（可选）
 * @param paragraphIds 当前 chunk 的段落 ID（可选，用于找出与前文同文的段落）
 * @returns 独立的 chunk 提示
 */
export async function buildIndependentChunkPrompt(
  taskType: TaskType,
  chunkIndex: number,
  totalChunks: number,
  chunkText: string,
  paragraphCountNote: string,
  maintenanceReminder: string,
  chapterId?: string,
  chapterTitle?: string,
  bookId?: string,
  hasPreviousParagraphs?: boolean,
  firstParagraphId?: string,
  languages: ExecutionLanguages = captureExecutionLanguages('zh-CN'),
  paragraphIds?: readonly string[],
): Promise<string> {
  const taskLabel = taskPromptLabel(taskType);

  // 工具提示：避免与 system prompt 重复，只保留最小必要提醒
  const contextToolsReminder = '\n\n' + agentText('aiContext.contextReminder', { task: taskLabel });

  const currentChunkContext = await buildCurrentChunkContext(
    bookId,
    chunkText,
    chapterId,
    languages,
    paragraphIds,
  );

  const startContextHint = buildStartContextHint(
    hasPreviousParagraphs,
    firstParagraphId,
    taskLabel,
  );

  if (chunkIndex === 0) {
    return buildFirstChunkPrompt({
      taskType,
      taskLabel,
      chunkIndex,
      totalChunks,
      chapterTitle,
      currentChunkContext,
      startContextHint,
      chunkText,
      paragraphCountNote,
      maintenanceReminder,
      contextToolsReminder,
    });
  }

  return buildSubsequentChunkPrompt({
    taskType,
    taskLabel,
    chunkIndex,
    totalChunks,
    currentChunkContext,
    startContextHint,
    chunkText,
    paragraphCountNote,
    maintenanceReminder,
  });
}

/**
 * 构建特殊指令部分（用于系统提示词）
 * @param specialInstructions 特殊指令字符串（如果存在）
 * @returns 格式化的特殊指令部分，如果没有则返回空字符串
 */
export function buildSpecialInstructionsSection(specialInstructions?: string): string {
  return specialInstructions
    ? '\n\n========================================\n[' +
        agentText('aiContext.special') +
        ']\n========================================\n' +
        specialInstructions +
        '\n'
    : '';
}

/**
 * 在书籍的 volumes 中按 chapterId 查找章节
 */
function findChapterInBook(book: Novel, chapterId: string): Chapter | undefined {
  for (const volume of book.volumes || []) {
    const foundChapter = volume.chapters?.find((c) => c.id === chapterId);
    if (foundChapter) {
      return foundChapter;
    }
  }
  return undefined;
}

/**
 * 根据任务类型解析特殊指令（章节级别覆盖书籍级别）
 */
export function resolveSpecialInstructionsForTask(
  book: Novel,
  chapter: Chapter | undefined,
  taskType: TaskType,
): string | undefined {
  switch (taskType) {
    case 'translation':
      return chapter?.translationInstructions || book.translationInstructions;
    case 'polish':
      return chapter?.polishInstructions || book.polishInstructions;
    case 'proofreading':
      return chapter?.proofreadingInstructions || book.proofreadingInstructions;
    default:
      return undefined;
  }
}

/**
 * 获取特殊指令（书籍级别或章节级别）
 * @param bookId 书籍 ID
 * @param chapterId 章节 ID
 * @param taskType 任务类型
 * @returns 特殊指令字符串（如果存在）
 */
export function getSpecialInstructions(
  bookId: string | undefined,
  chapterId: string | undefined,
  taskType: TaskType,
): string | undefined {
  if (!bookId) {
    return undefined;
  }

  try {
    // 动态导入 store 以避免循环依赖
    const booksStore = useBooksStore();
    const book = booksStore.getBookById(bookId);

    if (!book) {
      return undefined;
    }

    const chapter = chapterId ? findChapterInBook(book, chapterId) : undefined;
    return resolveSpecialInstructionsForTask(book, chapter, taskType);
  } catch (e) {
    console.warn(
      `[getSpecialInstructions] ⚠️ 获取书籍数据失败（书籍ID: ${bookId}）`,
      e instanceof Error ? e.message : e,
    );
    return undefined;
  }
}

/**
 * 构建前后段落上下文（用于单段落润色/校对）
 * @param currentParagraphId 当前段落 ID
 * @param allParagraphs 全章段落数组
 * @param count 前后各取多少段（默认 3）
 */
function buildSurroundingParagraphsContext(
  currentParagraphId: string,
  allParagraphs: Paragraph[],
  count: number = 3,
  languages: ExecutionLanguages = captureExecutionLanguages('zh-CN'),
): string {
  const currentIndex = allParagraphs.findIndex((p) => p.id === currentParagraphId);
  if (currentIndex === -1) return '';

  const formatParagraph = (p: Paragraph): string => {
    const translation = getSelectedTranslation(p, languages.targetLanguage);
    return agentText('aiContext.surrounding', {
      id: p.id,
      original: p.text,
      translation: translation ? agentText('aiContext.translationLine', { translation }) : '',
    });
  };

  const parts: string[] = [];

  // 前面的段落
  const prevStart = Math.max(0, currentIndex - count);
  const prevParagraphs = allParagraphs.slice(prevStart, currentIndex).filter((p) => p.text?.trim());
  if (prevParagraphs.length > 0) {
    parts.push('[' + agentText('aiContext.previousParagraphs') + ']');
    parts.push(...prevParagraphs.map(formatParagraph));
  }

  // 后面的段落
  const nextParagraphs = allParagraphs
    .slice(currentIndex + 1, currentIndex + 1 + count)
    .filter((p) => p.text?.trim());
  if (nextParagraphs.length > 0) {
    parts.push('[' + agentText('aiContext.nextParagraphs') + ']');
    parts.push(...nextParagraphs.map(formatParagraph));
  }

  return parts.length > 0 ? '\n\n' + parts.join('\n') + '\n' : '';
}

/**
 * 将角色别名数组格式化为 `别名：alias1 → 翻译1、alias2 → 翻译2` 形式的单行片段。
 * 空/未定义别名时返回 null，由调用方决定是否输出占位符（例如"别名：无"）。
 *
 * 供 context-builder 与 term-translation-service 等多处复用，保证别名格式一致。
 */
export function formatCharacterAliases(
  aliases: CharacterSetting['aliases'] | undefined,
  language: AppLocale = 'zh-CN',
): string | null {
  if (!aliases || aliases.length === 0) return null;
  const aliasList = aliases
    .map((alias) => `${alias.name} → ${getNameTranslation(alias, language)?.translation ?? ''}`)
    .join('、');
  return agentText('aiTasks.context.aliases', { aliases: aliasList });
}

/**
 * 将单个角色格式化为单行详情字符串：`name → translation | 性别：... | 描述：... | 说话风格：... | 别名：...`
 * 仅在文件内部使用，供多个上下文构建器复用，保证角色信息格式一致
 */
function formatCharacterDetail(c: CharacterSetting, languages: ExecutionLanguages): string {
  const { targetLanguage } = languages;
  const parts = [c.name + ' → ' + (getNameTranslation(c, targetLanguage)?.translation ?? '')];
  if (c.sex) {
    const sexKeys = {
      male: 'aiTasks.term.male',
      female: 'aiTasks.term.female',
      other: 'aiTasks.term.other',
    } as const;
    parts.push(
      agentText('aiTasks.term.sex', {
        value: agentText(sexKeys[c.sex]),
      }),
    );
  }
  if (c.description) parts.push(agentText('aiTasks.term.description', { value: c.description }));
  if (c.speakingStyle)
    parts.push(agentText('aiTasks.term.speakingStyle', { value: c.speakingStyle }));
  const aliases = formatCharacterAliases(c.aliases, targetLanguage);
  if (aliases) parts.push(aliases);
  return parts.join(' | ');
}

/**
 * 构建章节角色上下文（用于单段落润色/校对）
 * @param characters 本章出场的角色列表
 */
function buildChapterCharactersContext(
  characters: CharacterSetting[],
  languages: ExecutionLanguages,
): string {
  if (characters.length === 0) return '';
  const details = characters.map(
    (character) => '  - ' + formatCharacterDetail(character, languages),
  );
  return (
    '\n\n' +
    agentText('aiContext.heading', {
      label: agentText('aiContext.chapterCharacters'),
    }) +
    '\n' +
    details.join('\n') +
    '\n'
  );
}

/**
 * 从全章段落文本匹配本章出场角色，构建角色上下文片段
 */
function buildCharactersContextPart(
  bookId: string | undefined,
  allChapterParagraphs: Paragraph[],
  languages: ExecutionLanguages,
): string {
  if (!bookId) return '';
  const booksStore = useBooksStore();
  const book = booksStore.getBookById(bookId);
  if (!book) return '';
  // 用全章段落文本匹配角色
  const allText = allChapterParagraphs.map((p) => p.text).join('\n');
  const characters = findUniqueCharactersInText(allText, book.characterSettings || []);
  return buildChapterCharactersContext(characters, languages);
}

/**
 * 基于当前段落文本匹配相关术语，构建术语上下文片段
 */
function buildTermsContextPart(
  bookId: string | undefined,
  allChapterParagraphs: Paragraph[],
  currentParagraphId: string,
  languages: ExecutionLanguages,
): string {
  if (!bookId) return '';
  const booksStore = useBooksStore();
  const book = booksStore.getBookById(bookId);
  const currentParagraph = allChapterParagraphs.find((p) => p.id === currentParagraphId);
  if (!book || !currentParagraph?.text) return '';
  const terms = findUniqueTermsInText(currentParagraph.text, book.terminologies || []);
  const nearTerms = findNearTermsInText(
    currentParagraph.text,
    book.terminologies || [],
    book.characterSettings || [],
  );
  if (terms.length === 0 && nearTerms.length === 0) return '';
  const lines = terms.map(
    (term) =>
      '- ' +
      term.name +
      ' → ' +
      (getNameTranslation(term, languages.targetLanguage)?.translation ?? '') +
      (term.description ? ': ' + term.description : ''),
  );
  const nearSection = buildNearMatchSection('possibleTerms', nearTerms, languages);
  if (nearSection) lines.push(nearSection);
  return (
    '\n\n' +
    agentText('aiContext.heading', {
      label: agentText('aiContext.relatedTerms'),
    }) +
    '\n' +
    lines.join('\n') +
    '\n'
  );
}

/**
 * 构建单段落润色/校对的完整默认上下文
 */
export async function buildSingleParagraphDefaultContext(options: {
  languages?: ExecutionLanguages;
  currentParagraphId: string;
  allChapterParagraphs: Paragraph[];
  bookId?: string;
  chapterId?: string;
  chapterTitle?: string;
}): Promise<string> {
  const { currentParagraphId, allChapterParagraphs, bookId, chapterId, chapterTitle } = options;
  const languages = options.languages ?? captureExecutionLanguages('zh-CN');

  const parts: string[] = [];

  // 1. 书籍信息
  if (bookId) {
    const bookContext = await buildBookContextSection(bookId);
    if (bookContext) parts.push(bookContext);
  }

  // 2. 章节信息
  const chapterContext = buildChapterContextSection(chapterId, chapterTitle);
  if (chapterContext) parts.push(chapterContext);

  // 3. 本章角色
  const charactersContext = buildCharactersContextPart(bookId, allChapterParagraphs, languages);
  if (charactersContext) parts.push(charactersContext);

  // 4. 相关术语（基于当前段落文本匹配）
  const termsContext = buildTermsContextPart(
    bookId,
    allChapterParagraphs,
    currentParagraphId,
    languages,
  );
  if (termsContext) parts.push(termsContext);

  // 5. 前后段落上下文
  const surroundingContext = buildSurroundingParagraphsContext(
    currentParagraphId,
    allChapterParagraphs,
    3,
    languages,
  );
  if (surroundingContext) parts.push(surroundingContext);

  return parts.join('');
}
