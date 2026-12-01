import { fuzzyMatchIndexes } from 'src/services/library-query/keyword-match';
import type { AppLocale } from 'src/models/locale';
import type { Chapter, CharacterSetting, Novel, Paragraph, Terminology } from 'src/models/novel';
import type { AgentMcpWriteMode } from 'src/models/settings';
import {
  buildChunks,
  resolveRuntimeTaskChunkSize,
  resolveTaskChunkSize,
} from 'src/services/ai/tasks/utils/chunk-formatter';
import {
  buildChapterSemanticQuery,
  resolveSpecialInstructionsForTask,
  selectRelevantMemoriesForChunk,
} from 'src/services/ai/tasks/utils/context-builder';
import {
  MAX_PARAGRAPH_ID_EDIT_DISTANCE,
  checkOriginalTextPrefix,
  findBestParagraphIdMatch,
} from 'src/services/ai/tools/translation-batch-validation';
import type { ParagraphTranslationEdit } from 'src/services/localization/paragraph-edit';
import { getLanguageTranslation, getNameTranslation } from 'src/services/localization/selection';
import { titleOriginal } from 'src/services/localization/title-edit';
import { useBooksStore } from 'src/stores/books';
import { generateShortId } from 'src/utils/id-generator';
import {
  collectChunkEntities,
  collectPreviousChapterTail,
  collectRecentChapterTitles,
  collectSimilarChapterTitles,
  collectTranslatedBefore,
  listChaptersBefore,
  type ChapterTitleRef,
  type ChunkEntities,
  type ContinuityParagraph,
  type PreviousChapterTail,
} from 'src/services/library-query/chunk-context';
import {
  findRepeatedPassages,
  type RepeatedPassage,
} from 'src/services/library-query/repeated-passages';
import {
  reviewSubmittedTranslations,
  type SubmittedTranslation,
} from 'src/services/library-query/translation-checks';
import {
  collectTranslationStyleHints,
  type TranslationStyleHints,
} from 'src/services/library-query/translation-style';
import { isEmptyParagraph } from 'src/utils/text-utils';
import { buildExternalTranslationModelId } from 'src/utils/translation-model-label';
import {
  agentMcpError,
  isAgentMcpToolError,
  type AgentMcpExecutionContext,
  type AgentMcpToolSpec,
} from '../types';
import {
  formatCharacterSummary,
  formatTermSummary,
  FUZZY_PROPERTY,
  loadChapterParagraphs,
  parseLimit,
  parseNonNegativeInt,
  readTrimmedString,
  resolveBookAndChapterFromArgs,
} from './helpers';

/**
 * 一块默认最多多少段。字符预算（书籍的分块大小）是按站内翻译定的，短段落多的章节一块能有
 * 一两百段：响应容易超出 Agent 客户端的单次输出上限，也远多于一次提交适合带的段数。
 * 限到这个数之后，取一块正好对应一次提交和一次复核。响应的大小另由字节预算控制
 * （DEFAULT_RESPONSE_BYTE_BUDGET），段数上限只管一次提交的规模：40 段时网文的短段落、
 * compact 的续块明明还装得下，一章也要拆成五六块，所以放宽到 60。
 */
const DEFAULT_CHUNK_PARAGRAPH_LIMIT = 60;
const MAX_CHUNK_PARAGRAPH_LIMIT = 200;
/**
 * 默认字符预算的上限（原文字数）。书籍的分块大小可以设到 50000，那是给站内翻译用的；
 * 长段落的文体里 40 段就有一万多字，带上译文后响应同样会超出客户端的输出上限。
 * 书籍设得更小时按书籍的来；Agent 明确传入 chunk_size 时不受这个上限约束。
 */
const DEFAULT_CHUNK_CHARACTER_LIMIT = 4000;

/**
 * 整个响应（JSON 的 UTF-8 字节数）默认的预算。Antigravity 等客户端把超过 10 KiB 的工具结果
 * 存成文件，Agent 要多一轮读取；中日文每字 3 字节，正文之外还有角色、术语、记忆和上一章末尾，
 * 只按段数或原文字数都控制不住。先放上下文，剩下的空间再装段落：第一块自然少几段，
 * compact 的续块与短段落多的章节能多装。
 */
const DEFAULT_RESPONSE_BYTE_BUDGET = 9000;
const MIN_RESPONSE_BYTE_BUDGET = 2000;
const MAX_RESPONSE_BYTE_BUDGET = 1_000_000;
/** 并入章末尾巴时允许超出字节预算的比例（默认 9450 字节，仍低于 10 KiB） */
const TAIL_BYTE_RATIO = 1.05;
/**
 * 这一块之后只会剩下几段零头时（不超过 TINY_TAIL_PARAGRAPHS 段，按段数配额折算），
 * 允许超出字节预算的比例放宽到这个值：默认 10080 字节，仍低于 10 KiB。
 * 倒数第二块贴近预算时，5% 的余量装不下三五句话，Agent 就要为它们多跑一轮取块与提交。
 */
const TINY_TAIL_BYTE_RATIO = 1.12;
const TINY_TAIL_PARAGRAPHS = 8;
/**
 * 上下文（段落之外的全部内容）挤得这一块装不下本来能装的段落时，上下文最多占字节预算的这个比例。
 * 上下文先放、段落后放：上一章末尾是几段长段落、记忆又带出七八条时，上下文自己就能占满预算，
 * 首块只剩三五段正文（实测 9000 字节的预算只装了 5 段）。超出时按体积从大到小收紧
 * 上一章末尾、记忆、前文衔接与设定说明，并在 context_trimmed 里说明省掉了什么。
 */
const CONTEXT_BYTE_RATIO = 0.55;
/** 收紧上下文时记忆至少留这么多条（排在前面的最相关） */
const MIN_KEPT_MEMORIES = 2;
/** 收紧上下文时说明的合计额度最少降到这么多字 */
const MIN_TIGHTENED_DESCRIPTION_BUDGET = 150;
/** 收紧上下文最多走这么多步：每步去掉一段衔接、一条记忆，或把说明的额度减半 */
const MAX_TIGHTEN_STEPS = 24;
/** 翻译块里带上最近多少章的标题：对齐标题格式三条就够，站内翻译不受响应大小限制仍带 5 条 */
const CHUNK_RECENT_TITLE_COUNT = 3;

const utf8 = new TextEncoder();
const jsonByteLength = (value: unknown): number => utf8.encode(JSON.stringify(value)).length;

/**
 * 去掉空白、标点与符号后不超过这么多个字的段落算极短段落（「えっ？」「……」、弹幕式的短行），
 * 按半段计入段数上限：它们几乎不占响应和提交的体积，按整段算会让一章拆成很多块。
 */
const SHORT_PARAGRAPH_TEXT_LENGTH = 8;
const SHORT_PARAGRAPH_WEIGHT = 0.5;
const NON_CONTENT = /[\s\p{P}\p{S}]/gu;

/**
 * 这一块之后只剩很少几段时并入这一块，省掉一轮只有十来段的「取块 → 提交」。
 * 剩下的段数（按段数配额折算）不超过段数上限的四分之一、并入后合计不超过字符预算的
 * 1.25 倍时才并入；并入后整个响应的字节数另由 buildTranslationChunk 检查（TAIL_BYTE_RATIO）。
 */
const TAIL_PARAGRAPH_RATIO = 0.25;
const TAIL_CHARACTER_RATIO = 1.25;

function paragraphWeight(paragraph: Paragraph): number {
  const length = Array.from(paragraph.text.replace(NON_CONTENT, '')).length;
  return length <= SHORT_PARAGRAPH_TEXT_LENGTH ? SHORT_PARAGRAPH_WEIGHT : 1;
}

const totalWeight = (paragraphs: readonly Paragraph[]) =>
  paragraphs.reduce((sum, p) => sum + paragraphWeight(p), 0);

const totalLength = (paragraphs: readonly Paragraph[]) =>
  paragraphs.reduce((sum, p) => sum + p.text.length, 0);

/** 按顺序取到段数配额用完为止；第一段总会取到（配额至少为 1，每段最多计 1） */
function takeWithinParagraphQuota(paragraphs: readonly Paragraph[], quota: number): Paragraph[] {
  const taken: Paragraph[] = [];
  let used = 0;
  for (const paragraph of paragraphs) {
    const weight = paragraphWeight(paragraph);
    if (used + weight > quota) break;
    used += weight;
    taken.push(paragraph);
  }
  return taken;
}

function absorbShortTail(
  chunk: Paragraph[],
  candidates: readonly Paragraph[],
  maxParagraphs: number,
  chunkSize: number,
): Paragraph[] {
  // 这一块是候选段落的开头一段，其后的就是剩下的
  const tail = candidates.slice(chunk.length);
  if (tail.length === 0 || totalWeight(tail) > Math.floor(maxParagraphs * TAIL_PARAGRAPH_RATIO)) {
    return chunk;
  }
  return totalLength(chunk) + totalLength(tail) <= chunkSize * TAIL_CHARACTER_RATIO
    ? [...chunk, ...tail]
    : chunk;
}

interface FailedBatchItem {
  paragraph_id: string;
  error_code: string;
  error: string;
}

async function persistChapterTitleTranslation(
  bookId: string,
  chapter: Chapter,
  targetLanguage: AppLocale,
  titleTranslation: string,
  externalModelId: string,
  keepChapterLoaded: boolean,
): Promise<void> {
  const booksStore = useBooksStore();
  await booksStore.editTitle(
    bookId,
    targetLanguage,
    {
      kind: 'chapter',
      id: chapter.id,
      expectedOriginal: titleOriginal(chapter.title),
      translation: titleTranslation,
      aiModelId: externalModelId,
    },
    targetLanguage,
  );
  if (keepChapterLoaded) {
    await booksStore.refreshBookFromStorage(bookId, chapter.id);
  }
}

function isTranslatedForLanguage(paragraph: Paragraph, language: AppLocale): boolean {
  const tr = getLanguageTranslation(paragraph, language);
  return Boolean(tr && tr.translation.trim().length > 0);
}

function countChapterProgress(paragraphs: readonly Paragraph[], language: AppLocale) {
  let total = 0;
  let translated = 0;
  let firstUntranslatedIndex: number | null = null;
  for (let i = 0; i < paragraphs.length; i++) {
    const p = paragraphs[i]!;
    if (isEmptyParagraph(p.text)) continue;
    total += 1;
    if (isTranslatedForLanguage(p, language)) {
      translated += 1;
    } else if (firstUntranslatedIndex === null) {
      firstUntranslatedIndex = i;
    }
  }
  return {
    total,
    translated,
    remainingUntranslated: total - translated,
    firstUntranslatedIndex,
  };
}

function collectCandidateParagraphs(
  allParagraphs: readonly Paragraph[],
  cursor: number,
  mode: 'untranslated' | 'all',
  targetLanguage: AppLocale,
): { candidates: Paragraph[]; indexById: Map<string, number> } {
  const indexById = new Map<string, number>();
  const candidates: Paragraph[] = [];
  for (let i = cursor; i < allParagraphs.length; i++) {
    const p = allParagraphs[i]!;
    if (isEmptyParagraph(p.text)) continue;
    if (mode === 'untranslated' && isTranslatedForLanguage(p, targetLanguage)) continue;
    indexById.set(p.id, i);
    candidates.push(p);
  }
  return { candidates, indexById };
}

function findNextCursor(
  allParagraphs: readonly Paragraph[],
  lastOriginalIdx: number,
  mode: 'untranslated' | 'all',
  targetLanguage: AppLocale,
): number | null {
  for (let i = lastOriginalIdx + 1; i < allParagraphs.length; i++) {
    const p = allParagraphs[i]!;
    if (isEmptyParagraph(p.text)) continue;
    if (mode === 'untranslated' && isTranslatedForLanguage(p, targetLanguage)) continue;
    return i;
  }
  return null;
}

function getChapterTitleTranslation(chapter: Chapter, language: AppLocale): string {
  if (typeof chapter.title !== 'object') return '';
  return getNameTranslation(chapter.title, language)?.translation ?? '';
}

/**
 * 翻译块里每条术语与角色的说明最多带这么多字。说明常常是大段的剧情简介，一块命中十来个角色时
 * 光说明就有几千字，新章节的第一块（不能用 compact）容易超出 Agent 客户端内联显示的上限。
 */
const CHUNK_DESCRIPTION_LIMIT = 150;
/** 一块里说明合计最多带这么多字：命中的条目多时，长说明的截短长度随之收紧 */
const CHUNK_DESCRIPTION_BUDGET = 600;
/** 条目再多，每条说明也至少保留这么多字 */
const MIN_CHUNK_DESCRIPTION_LIMIT = 40;

/**
 * 每条说明的截短长度：短说明照常带全，剩下的预算由长说明平分，
 * 结果限制在 MIN_CHUNK_DESCRIPTION_LIMIT..CHUNK_DESCRIPTION_LIMIT 之间。
 */
function resolveDescriptionLimit(descriptions: readonly string[], budget: number): number {
  const lengths = descriptions.map((d) => Array.from(d).length).sort((a, b) => a - b);
  let remaining = budget;
  for (let i = 0; i < lengths.length; i++) {
    const share = remaining / (lengths.length - i);
    const length = lengths[i]!;
    if (length > share) {
      return Math.max(
        MIN_CHUNK_DESCRIPTION_LIMIT,
        Math.min(CHUNK_DESCRIPTION_LIMIT, Math.floor(share)),
      );
    }
    remaining -= length;
  }
  return CHUNK_DESCRIPTION_LIMIT;
}

/** 说明过长时只留开头并标明；全文可用 list_terms / list_characters 读取 */
function clipDescription<T extends { description: string }>(
  summary: T,
  limit: number,
): T & { description_truncated?: true } {
  const chars = Array.from(summary.description);
  if (chars.length <= limit) return summary;
  return {
    ...summary,
    description: `${chars.slice(0, limit).join('')}…`,
    description_truncated: true,
  };
}

/** 说明的截短长度；null 表示不带说明（compact，或 include_descriptions: false） */
type DescriptionLimit = number | null;

/** 不带说明时术语只给名称与译法：同一章的后续块里这些说明都是重复的 */
function formatChunkTerm(term: Terminology, language: AppLocale, limit: DescriptionLimit) {
  const full = formatTermSummary(term, language);
  return limit === null
    ? { id: full.id, name: full.name, translation: full.translation }
    : clipDescription(full, limit);
}

/**
 * 不带说明时角色仍保留性别与说话风格：后续块才出场的角色同样需要口吻，
 * 说话风格空着时 Agent 也能看出需要补全。
 */
function formatChunkCharacter(
  char: CharacterSetting,
  language: AppLocale,
  limit: DescriptionLimit,
) {
  const full = formatCharacterSummary(char, language);
  if (limit !== null) return clipDescription(full, limit);
  const { description: _description, ...rest } = full;
  return rest;
}

/** compact 模式下省略的元数据：同一章的续块里它们与第一块相同 */
const COMPACT_OMITTED_METADATA = [
  'target_language',
  'enable_original_text_validation',
  'mode',
] as const;

/**
 * compact 模式下，章节标题只在续块里省略。前面还没有已译段落的块是这一章的开头：
 * 连着翻译同一本书的几章时，下一章的第一块也可以用 compact，标题仍要给出来翻译。
 */
const COMPACT_CHAPTER_TITLE_FIELDS = [
  'chapter_title_original',
  'chapter_title_translation',
] as const;

/** compact 模式下为空时省略的字段：缺少即表示没有 */
const COMPACT_OPTIONAL_LISTS = [
  'context_before',
  'matched_terms',
  'matched_characters',
  'possible_terms',
  'possible_characters',
  'repeated_passages',
  'memories',
] as const;

/**
 * compact 模式的响应：去掉续块里重复的元数据、为空的列表、为 null 的 previous_chapter_tail
 * 与空的特殊指令。段落、进度与续取用的字段（paragraphs、completed、has_more、next_cursor）
 * 总是保留，空的 paragraphs 本身就表示没有可处理的段落。
 */
function compactChunkPayload<T extends Record<string, unknown>>(payload: T): Partial<T> {
  const result: Record<string, unknown> = { ...payload };
  for (const key of COMPACT_OMITTED_METADATA) delete result[key];
  const paragraphs = Array.isArray(result.paragraphs) ? result.paragraphs : [];
  const contextBefore = Array.isArray(result.context_before) ? result.context_before : [];
  const startsChapter = paragraphs.length > 0 && contextBefore.length === 0;
  if (!startsChapter) {
    for (const key of COMPACT_CHAPTER_TITLE_FIELDS) delete result[key];
  }
  for (const key of COMPACT_OPTIONAL_LISTS) {
    const value = result[key];
    if (Array.isArray(value) && value.length === 0) delete result[key];
  }
  if (result.previous_chapter_tail === null) delete result.previous_chapter_tail;
  if (result.special_instructions === '') delete result.special_instructions;
  return result as Partial<T>;
}

function resolveBatchItemId(
  rawId: string,
  paragraphById: Map<string, Paragraph>,
  allowedIds: Set<string>,
  warnings: string[],
): { ok: true; id: string } | { ok: false; failure: FailedBatchItem } {
  if (paragraphById.has(rawId)) return { ok: true, id: rawId };
  const match = findBestParagraphIdMatch(rawId, allowedIds, MAX_PARAGRAPH_ID_EDIT_DISTANCE);
  if (match.type === 'matched') {
    warnings.push(`Corrected paragraph_id "${rawId}" -> "${match.matchedId}"`);
    return { ok: true, id: match.matchedId };
  }
  if (match.type === 'ambiguous') {
    return {
      ok: false,
      failure: {
        paragraph_id: rawId,
        error_code: 'AMBIGUOUS_PARAGRAPH_ID',
        error: `Ambiguous paragraph_id "${rawId}", candidates: ${match.candidateIds.join(', ')}`,
      },
    };
  }
  return {
    ok: false,
    failure: {
      paragraph_id: rawId,
      error_code: 'INVALID_PARAGRAPH_ID',
      error: `Paragraph not found in chapter: ${rawId}`,
    },
  };
}

/** 按写入方式生成一条译文修改：追加为新版本并选用，或就地修改当前选用的版本 */
export function buildEditForParagraph(
  targetParagraph: Paragraph,
  translatedText: string,
  writeMode: AgentMcpWriteMode,
  targetLanguage: AppLocale,
  externalModelId: string,
): ParagraphTranslationEdit {
  const currentSelected = getLanguageTranslation(targetParagraph, targetLanguage);
  if (writeMode === 'overwrite' && currentSelected) {
    return {
      type: 'update',
      paragraphId: targetParagraph.id,
      originalText: targetParagraph.text,
      translationId: currentSelected.id,
      text: translatedText,
    };
  }
  return {
    type: 'append',
    paragraphId: targetParagraph.id,
    originalText: targetParagraph.text,
    translation: {
      id: generateShortId(),
      translation: translatedText,
      aiModelId: externalModelId,
      language: targetLanguage,
    },
    selectNew: true,
  };
}

function parseSingleSubmissionItem(
  raw: unknown,
  index: number,
  options: {
    paragraphById: Map<string, Paragraph>;
    allowedIds: Set<string>;
    seenIds: Set<string>;
    enablePrefixValidation: boolean;
    writeMode: AgentMcpWriteMode;
    targetLanguage: AppLocale;
    externalModelId: string;
    warnings: string[];
  },
): { edit?: ParagraphTranslationEdit; failure?: FailedBatchItem } {
  if (!raw || typeof raw !== 'object') {
    return {
      failure: {
        paragraph_id: `#${index}`,
        error_code: 'EMPTY_PARAGRAPH_ITEM',
        error: 'Paragraph item must be an object.',
      },
    };
  }
  const rec = raw as Record<string, unknown>;
  const rawId = readTrimmedString(rec.paragraph_id);
  const translatedText = typeof rec.translated_text === 'string' ? rec.translated_text : '';
  if (!rawId) {
    return {
      failure: {
        paragraph_id: `#${index}`,
        error_code: 'MISSING_PARAGRAPH_ID',
        error: 'paragraph_id is required.',
      },
    };
  }
  if (!translatedText.trim()) {
    return {
      failure: {
        paragraph_id: rawId,
        error_code: 'MISSING_TRANSLATION',
        error: 'translated_text must be non-empty.',
      },
    };
  }

  const resolved = resolveBatchItemId(
    rawId,
    options.paragraphById,
    options.allowedIds,
    options.warnings,
  );
  if (!resolved.ok) return { failure: resolved.failure };
  if (options.seenIds.has(resolved.id)) {
    return {
      failure: {
        paragraph_id: resolved.id,
        error_code: 'DUPLICATE_PARAGRAPHS',
        error: `Duplicate paragraph_id in batch: ${resolved.id}`,
      },
    };
  }
  options.seenIds.add(resolved.id);

  const targetParagraph = options.paragraphById.get(resolved.id)!;
  if (options.enablePrefixValidation) {
    const prefix = readTrimmedString(rec.original_text_prefix);
    const prefixCheck = checkOriginalTextPrefix(prefix, targetParagraph.text.trim());
    if (prefixCheck.warning) {
      options.warnings.push(
        `Paragraph ${resolved.id}: original_text_prefix exceeds recommended length (${prefixCheck.warning.limit}).`,
      );
    }
    if (prefixCheck.failure) {
      return {
        failure: {
          paragraph_id: resolved.id,
          error_code: prefixCheck.failure.errorCode,
          error: `Original text prefix validation failed (${prefixCheck.failure.errorCode}) for paragraph ${resolved.id}.`,
        },
      };
    }
  }

  return {
    edit: buildEditForParagraph(
      targetParagraph,
      translatedText,
      options.writeMode,
      options.targetLanguage,
      options.externalModelId,
    ),
  };
}

type ChunkMode = 'untranslated' | 'all';

interface ChunkOptions {
  mode: ChunkMode;
  cursor: number;
  contextBeforeCount: number;
  chunkSize: number;
  taskType: 'translation' | 'polish' | 'proofreading';
  compact: boolean;
  includeDescriptions: boolean;
  maxParagraphs: number;
  byteBudget: number;
}

function parseByteBudget(raw: unknown): number {
  const value = Number(raw);
  if (raw === undefined || raw === null || !Number.isFinite(value) || value <= 0) {
    return DEFAULT_RESPONSE_BYTE_BUDGET;
  }
  return Math.min(MAX_RESPONSE_BYTE_BUDGET, Math.max(MIN_RESPONSE_BYTE_BUDGET, Math.trunc(value)));
}

function parseChunkOptions(args: Record<string, unknown>, book: Novel): ChunkOptions {
  const compact = args.compact === true;
  return {
    mode: args.mode === 'all' ? 'all' : 'untranslated',
    cursor: parseNonNegativeInt(args.cursor, 0),
    contextBeforeCount: Math.min(10, parseNonNegativeInt(args.context_before, 3)),
    chunkSize:
      args.chunk_size !== undefined
        ? resolveRuntimeTaskChunkSize(Number(args.chunk_size))
        : Math.min(resolveTaskChunkSize(book.translationChunkSize), DEFAULT_CHUNK_CHARACTER_LIMIT),
    taskType:
      args.task_type === 'polish' || args.task_type === 'proofreading'
        ? args.task_type
        : 'translation',
    compact,
    includeDescriptions: !compact && args.include_descriptions !== false,
    maxParagraphs: parseLimit(
      // 0 与非法值都按默认值处理
      Number(args.max_paragraphs) >= 1 ? args.max_paragraphs : undefined,
      DEFAULT_CHUNK_PARAGRAPH_LIMIT,
      MAX_CHUNK_PARAGRAPH_LIMIT,
    ),
    byteBudget: parseByteBudget(args.max_response_bytes),
  };
}

/** 本块要用到的上下文：按段数与字符预算取出的最大一块算一次，裁短后沿用 */
interface ChunkContext {
  contextBefore: ContinuityParagraph[];
  previousTail: PreviousChapterTail | null;
  styleHints: TranslationStyleHints | null;
  memories: Array<{ id: string; summary: string; content: string }>;
  repeatedPassages: RepeatedPassage[];
}

/** 上下文收紧了多少（见 CONTEXT_BYTE_RATIO）；都为初始值时表示没有收紧 */
interface ContextTightening {
  /** 上一章末尾去掉了前面几段 */
  tailDropped: number;
  /** 本章前文的衔接去掉了前面几段 */
  contextBeforeDropped: number;
  /** 记忆去掉了排在后面的几条 */
  memoriesDropped: number;
  /** 说明合计最多带多少字 */
  descriptionBudget: number;
}

interface ChunkState {
  book: Novel;
  language: AppLocale;
  options: ChunkOptions;
  allParagraphs: Paragraph[];
  indexById: Map<string, number>;
  progress: ReturnType<typeof countChapterProgress>;
  basePayload: Record<string, unknown>;
  context: ChunkContext;
  tightening: ContextTightening;
  /** 一段原文命中的术语与角色；裁短、收紧上下文时同一段文字会反复组装，匹配只做一次 */
  entitiesOf: (chunkText: string) => ChunkEntities;
}

function memoizeChunkEntities(book: Novel): ChunkState['entitiesOf'] {
  const cache = new Map<string, ChunkEntities>();
  return (chunkText) => {
    let entities = cache.get(chunkText);
    if (!entities) {
      entities = collectChunkEntities(book, chunkText);
      cache.set(chunkText, entities);
    }
    return entities;
  };
}

function formatChunkParagraph(paragraph: Paragraph, state: ChunkState) {
  return {
    index: state.indexById.get(paragraph.id) ?? 0,
    id: paragraph.id,
    text: paragraph.text,
    ...(state.options.mode === 'all'
      ? {
          current_translation:
            getLanguageTranslation(paragraph, state.language)?.translation ?? null,
        }
      : {}),
  };
}

/** 上一章末尾只用来对齐语气与标点：不带段落 ID 与序号，省下响应体积 */
function formatPreviousTail(tail: PreviousChapterTail | null, dropped: number) {
  if (!tail) return null;
  return {
    chapter_id: tail.title.chapter.id,
    title_original: tail.title.original,
    title_translation: tail.title.translation,
    // 收紧时去掉的是离本章远的那几段
    paragraphs: tail.paragraphs
      .slice(dropped)
      .map((p) => ({ original: p.original, translation: p.translation })),
  };
}

const formatTitleRef = (title: ChapterTitleRef) => ({
  title_original: title.original,
  title_translation: title.translation,
});

/** 收紧上下文时省掉了什么；没有收紧时返回 null */
function describeTightening(state: ChunkState) {
  const { tightening } = state;
  const trimmed = {
    ...(tightening.tailDropped > 0
      ? { previous_chapter_tail_omitted: tightening.tailDropped }
      : {}),
    ...(tightening.contextBeforeDropped > 0
      ? { context_before_omitted: tightening.contextBeforeDropped }
      : {}),
    ...(tightening.memoriesDropped > 0 ? { memories_omitted: tightening.memoriesDropped } : {}),
    ...(tightening.descriptionBudget < CHUNK_DESCRIPTION_BUDGET
      ? { descriptions_shortened: true }
      : {}),
  };
  return Object.keys(trimmed).length > 0 ? trimmed : null;
}

/** 本块命中的术语与角色，以及说明的截短长度 */
function formatChunkEntities(state: ChunkState, chunkText: string) {
  const { language } = state;
  const { terms, characters, nearTerms, nearCharacters, sharedNameOnly } =
    state.entitiesOf(chunkText);
  // 说明的额度只分给确定命中的条目；只靠共用的姓或别名带出来的角色在场与否并不确定，不带说明
  const certain = characters.filter((char) => !sharedNameOnly.has(char.id));
  const limit: DescriptionLimit = state.options.includeDescriptions
    ? resolveDescriptionLimit(
        [...terms, ...certain].map((entity) => entity.description ?? ''),
        state.tightening.descriptionBudget,
      )
    : null;
  return {
    matched_terms: terms.map((term) => formatChunkTerm(term, language, limit)),
    matched_characters: characters.map((char) => {
      const sharedNames = sharedNameOnly.get(char.id);
      return sharedNames
        ? { ...formatChunkCharacter(char, language, null), ambiguous_match: sharedNames }
        : formatChunkCharacter(char, language, limit);
    }),
    // 原文写法与名称接近但不完全相同（错字、异写）：不是确定命中，由 Agent 自行确认。
    // 多数是巧合，所以只给认出它所需的名称、译法与原文写法，不占说明的额度；
    // 确认是同一个条目后，完整的设定用 list_terms / list_characters 读取
    possible_terms: nearTerms.map((match) => ({
      ...formatChunkTerm(match.item, language, null),
      text_in_source: match.matchedText,
    })),
    possible_characters: nearCharacters.map((match) => {
      const { id, name, translation, sex } = formatCharacterSummary(match.item, language);
      return { id, name, translation, sex, text_in_source: match.matchedText };
    }),
  };
}

/** 按选定的段落组装响应；compact 时去掉续块里重复和为空的字段 */
function assembleChunk(state: ChunkState, selected: readonly Paragraph[]): Record<string, unknown> {
  const { options, progress, context, tightening } = state;
  const trimmed = describeTightening(state);
  const lastIndex = state.indexById.get(selected[selected.length - 1]!.id) ?? 0;
  const nextInOrder = findNextCursor(state.allParagraphs, lastIndex, options.mode, state.language);
  const selectedIds = new Set(selected.map((p) => p.id));
  const payload = {
    ...state.basePayload,
    completed: false,
    // 这一块之后是否还有下一块：all 模式看章末，untranslated 模式看本块之外是否还有未译段落
    has_more:
      options.mode === 'all'
        ? nextInOrder !== null
        : progress.remainingUntranslated > selected.length,
    paragraphs: selected.map((p) => formatChunkParagraph(p, state)),
    context_before: context.contextBefore.slice(tightening.contextBeforeDropped),
    previous_chapter_tail: formatPreviousTail(context.previousTail, tightening.tailDropped),
    ...(context.styleHints ? { style_hints: context.styleHints } : {}),
    ...formatChunkEntities(state, selected.map((p) => p.text).join('\n')),
    repeated_passages: context.repeatedPassages
      .filter((passage) => selectedIds.has(passage.paragraphId))
      .map((passage) => ({
        paragraph_id: passage.paragraphId,
        chapter_id: passage.chapter.id,
        title_original: titleOriginal(passage.chapter.title),
        index: passage.index,
        translation: passage.translation,
      })),
    memories: context.memories.slice(0, context.memories.length - tightening.memoriesDropped),
    ...(trimmed ? { context_trimmed: trimmed } : {}),
    // untranslated 模式返回当前最早未翻索引，确保即使调用方直接透传该游标也不会跳过本块中提交失败的段落
    next_cursor: options.mode === 'untranslated' ? progress.firstUntranslatedIndex : nextInOrder,
  };
  return options.compact ? compactChunkPayload(payload) : payload;
}

/** 裁短后再试着多装段落时，最多重新组装这么多次：每次都要重新匹配术语与角色 */
const MAX_REFIT_PROBES = 4;

/**
 * 响应超出字节预算时裁短这一块。先按裁短前的体积保守地装一遍（fitParagraphsToBudget），
 * 这一遍一定放得下；但段落之外的体积是按整块命中的术语、角色算的，后文才出场的角色
 * 会白白占掉首块的预算（实测只用到预算的三分之一）。所以再在「已经放得下的段数」与
 * 「整块」之间折半试探，按实际带出的设定找到放得下的最多段数。
 */
function fitChunkToBudget(
  state: ChunkState,
  fullPayload: Record<string, unknown>,
  quota: readonly Paragraph[],
  /** 整块（quota）本身是否已知放不下 */
  quotaOverflows: boolean,
): Record<string, unknown> {
  const { byteBudget } = state.options;
  let fits = fitParagraphsToBudget(state, fullPayload, quota).length;
  let best = assembleChunk(state, quota.slice(0, fits));
  let ceiling = quotaOverflows ? quota.length - 1 : quota.length;
  for (let probe = 0; probe < MAX_REFIT_PROBES && fits < ceiling; probe++) {
    const count = Math.ceil((fits + ceiling) / 2);
    const payload = assembleChunk(state, quota.slice(0, count));
    if (jsonByteLength(payload) <= byteBudget) {
      fits = count;
      best = payload;
    } else {
      ceiling = count - 1;
    }
  }
  return best;
}

/**
 * 段落之外的部分放不下时，从这一块的开头起按字节装段落，直到装满预算（至少一段）。
 * 段落之外的体积按裁短前算：裁短后命中的术语、角色只会更少，实际只会更小。
 */
function fitParagraphsToBudget(
  state: ChunkState,
  fullPayload: Record<string, unknown>,
  paragraphs: readonly Paragraph[],
): Paragraph[] {
  let used = jsonByteLength(fullPayload) - jsonByteLength(fullPayload.paragraphs) + 2;
  const kept: Paragraph[] = [];
  for (const paragraph of paragraphs) {
    const size = jsonByteLength(formatChunkParagraph(paragraph, state)) + (kept.length > 0 ? 1 : 0);
    if (kept.length > 0 && used + size > state.options.byteBudget) break;
    used += size;
    kept.push(paragraph);
  }
  return kept;
}

const utf8Length = (text: string) => utf8.encode(text).length;

/** 一组术语或角色条目里说明的字节数 */
function descriptionBytes(entries: unknown): number {
  if (!Array.isArray(entries)) return 0;
  return (entries as Array<{ description?: unknown }>).reduce(
    (sum, entry) =>
      sum + (typeof entry.description === 'string' ? utf8Length(entry.description) : 0),
    0,
  );
}

/** 上下文里可以收紧的部分：现在占多少字节，以及收紧一步的做法（已经到底时为 null） */
function tighteningSteps(state: ChunkState, payload: Record<string, unknown>) {
  const { tightening, context, options } = state;
  const tail = (payload.previous_chapter_tail as { paragraphs?: unknown[] } | null | undefined)
    ?.paragraphs;
  const contextBefore = Array.isArray(payload.context_before) ? payload.context_before : [];
  const memories = Array.isArray(payload.memories) ? payload.memories : [];
  return [
    {
      bytes: tail ? jsonByteLength(tail) : 0,
      apply: tail && tail.length > 1 ? () => (tightening.tailDropped += 1) : null,
    },
    {
      bytes: jsonByteLength(contextBefore),
      apply: contextBefore.length > 1 ? () => (tightening.contextBeforeDropped += 1) : null,
    },
    {
      bytes: jsonByteLength(memories),
      apply:
        context.memories.length - tightening.memoriesDropped > MIN_KEPT_MEMORIES
          ? () => (tightening.memoriesDropped += 1)
          : null,
    },
    {
      bytes: descriptionBytes(payload.matched_terms) + descriptionBytes(payload.matched_characters),
      apply:
        options.includeDescriptions &&
        tightening.descriptionBudget > MIN_TIGHTENED_DESCRIPTION_BUDGET
          ? () =>
              (tightening.descriptionBudget = Math.max(
                MIN_TIGHTENED_DESCRIPTION_BUDGET,
                Math.floor(tightening.descriptionBudget / 2),
              ))
          : null,
    },
  ];
}

/**
 * 这一块被字节预算裁短、而上下文占了预算的一大半时，收紧上下文（见 CONTEXT_BYTE_RATIO）。
 * 每一步收紧当前体积最大、还能再收的那一部分：上一章末尾与本章前文去掉离得最远的一段（至少留一段），
 * 记忆去掉排在最后的一条（至少留 MIN_KEPT_MEMORIES 条），说明的额度减半。
 * 特殊指令、命中条目的译法与说话风格、标点统计、标题参考不动。
 * @returns 是否收紧了什么；收紧之后调用方应当重新装段落
 */
function tightenContext(state: ChunkState, selected: readonly Paragraph[]): boolean {
  const cap = Math.floor(state.options.byteBudget * CONTEXT_BYTE_RATIO);
  let tightened = false;
  for (let step = 0; step < MAX_TIGHTEN_STEPS; step++) {
    const payload = assembleChunk(state, selected);
    if (jsonByteLength(payload) - jsonByteLength(payload.paragraphs) <= cap) break;
    const next = tighteningSteps(state, payload)
      .filter((part) => part.apply !== null && part.bytes > 0)
      .sort((a, b) => b.bytes - a.bytes)[0];
    if (!next?.apply) break;
    next.apply();
    tightened = true;
  }
  return tightened;
}

async function loadChunkContext(
  book: Novel,
  chapter: Chapter,
  language: AppLocale,
  options: ChunkOptions,
  allParagraphs: Paragraph[],
  chunk: readonly Paragraph[],
  firstIndex: number,
  entitiesOf: ChunkState['entitiesOf'],
): Promise<ChunkContext> {
  const previousChapters = listChaptersBefore(book, chapter.id);
  const chunkText = chunk.map((p) => p.text).join('\n');
  // 与站内翻译用同一套匹配（姓名拆分、注音归一化），并且只把本块命中的术语和角色交给记忆打分：
  // 关键词得分是「命中数 ÷ 传入的实体数」，传全书的设定会把得分稀释到阈值以下
  const { terms, characters } = entitiesOf(chunkText);
  const selectedMemories = await selectRelevantMemoriesForChunk(
    book.id,
    chunkText,
    terms,
    characters,
    buildChapterSemanticQuery(chapter, language),
    language,
  );
  const contextBefore = collectTranslatedBefore(
    allParagraphs,
    firstIndex,
    options.contextBeforeCount,
    language,
  );
  return {
    contextBefore,
    previousTail:
      contextBefore.length === 0
        ? await collectPreviousChapterTail(
            previousChapters[previousChapters.length - 1],
            options.contextBeforeCount,
            language,
          )
        : null,
    // 书籍没写标点约定时，Agent 靠它对齐前文的写法；续块已经看过，不再重复统计
    styleHints: options.compact
      ? null
      : await collectTranslationStyleHints(allParagraphs, previousChapters, language),
    memories: selectedMemories.memories.map((m) => ({
      id: m.id,
      summary: m.summary,
      content: m.content,
    })),
    // 回忆、首尾呼应、前后篇里原样重复的句子：带上前文的译法，紧邻的 context_before 看不到它们
    repeatedPassages: await findRepeatedPassages({
      targets: chunk,
      currentChapter: chapter,
      currentParagraphs: allParagraphs,
      beforeIndex: firstIndex,
      previousChapters,
      language,
    }),
  };
}

/** 从游标起的候选段落；untranslated 模式下游标之后没有、章节前部仍有未译段时回绕到最早的未译段 */
function collectChunkCandidates(
  allParagraphs: readonly Paragraph[],
  options: ChunkOptions,
  progress: ReturnType<typeof countChapterProgress>,
  language: AppLocale,
) {
  const found = collectCandidateParagraphs(allParagraphs, options.cursor, options.mode, language);
  // 绝不在还有未翻/失败段时误报 completed: true
  if (
    found.candidates.length === 0 &&
    options.mode === 'untranslated' &&
    progress.remainingUntranslated > 0 &&
    progress.firstUntranslatedIndex !== null
  ) {
    return collectCandidateParagraphs(
      allParagraphs,
      progress.firstUntranslatedIndex,
      options.mode,
      language,
    );
  }
  return found;
}

/**
 * 对齐标题格式用的参考（不带章节 ID）：最近几章的标题；本章标题是间章、番外这类
 * 最近几章里没有的形式时，另给之前同一形式的已译标题（没有时省略该字段）。
 */
function formatTitleReferences(book: Novel, chapter: Chapter, language: AppLocale) {
  const previous = listChaptersBefore(book, chapter.id);
  const recent = collectRecentChapterTitles(previous, language, CHUNK_RECENT_TITLE_COUNT);
  const similar = collectSimilarChapterTitles(
    previous,
    titleOriginal(chapter.title),
    recent,
    language,
  );
  return {
    recent_chapter_titles: recent.map(formatTitleRef),
    ...(similar.length > 0 ? { similar_chapter_titles: similar.map(formatTitleRef) } : {}),
  };
}

/**
 * 按整个响应的字节预算从候选里选出这一块：并入章末尾巴时可略微超出，超出更多就不并入并裁短
 * （只剩几段零头时除外）。
 * @param quota 按段数配额与字符预算取出的一块
 * @param upper quota 加上可以并入的章末尾巴
 * @param reachesEnd upper 是否已经到了本次候选的末尾
 */
function selectWithinByteBudget(
  state: ChunkState,
  quota: readonly Paragraph[],
  upper: readonly Paragraph[],
  reachesEnd: boolean,
): Record<string, unknown> {
  const { byteBudget } = state.options;
  const full = assembleChunk(state, upper);
  const limit = upper.length > quota.length ? Math.floor(byteBudget * TAIL_BYTE_RATIO) : byteBudget;
  const fullBytes = jsonByteLength(full);
  if (fullBytes <= limit) return full;
  const fitted = fitChunkToBudget(state, full, quota, upper.length === quota.length);
  // 裁短后这一章只剩几段零头：宁可略微超出预算一次给完
  const leftover = upper.slice(paragraphCount(fitted));
  if (
    reachesEnd &&
    leftover.length > 0 &&
    totalWeight(leftover) <= TINY_TAIL_PARAGRAPHS &&
    fullBytes <= Math.floor(byteBudget * TINY_TAIL_BYTE_RATIO)
  ) {
    return full;
  }
  return fitted;
}

const paragraphCount = (payload: Record<string, unknown>): number =>
  Array.isArray(payload.paragraphs) ? payload.paragraphs.length : 0;

async function buildTranslationChunk(args: Record<string, unknown>, ctx: AgentMcpExecutionContext) {
  const resolved = resolveBookAndChapterFromArgs(args, ctx);
  if (!resolved.ok) return resolved.error;
  const { book, chapter, targetLanguage } = resolved;
  const options = parseChunkOptions(args, book);

  const allParagraphs = await loadChapterParagraphs(chapter);
  const progress = countChapterProgress(allParagraphs, targetLanguage);
  const { candidates, indexById } = collectChunkCandidates(
    allParagraphs,
    options,
    progress,
    targetLanguage,
  );

  const basePayload = {
    book_id: book.id,
    chapter_id: chapter.id,
    chapter_title_original: titleOriginal(chapter.title),
    chapter_title_translation: getChapterTitleTranslation(chapter, targetLanguage),
    target_language: targetLanguage,
    enable_original_text_validation: Boolean(book.enableOriginalTextValidation),
    mode: options.mode,
    special_instructions: resolveSpecialInstructionsForTask(book, chapter, options.taskType) ?? '',
    chapter_total_count: progress.total,
    chapter_translated_count: progress.translated,
    remaining_untranslated_count: progress.remainingUntranslated,
    ...(options.compact ? {} : formatTitleReferences(book, chapter, targetLanguage)),
  };

  if (candidates.length === 0) {
    const done = {
      ...basePayload,
      completed: true,
      has_more: false,
      paragraphs: [],
      context_before: [],
      previous_chapter_tail: null,
      matched_terms: [],
      matched_characters: [],
      possible_terms: [],
      possible_characters: [],
      repeated_passages: [],
      memories: [],
      next_cursor: null,
    };
    return options.compact ? compactChunkPayload(done) : done;
  }

  // 先按段数配额与字符预算取出最大的一块（含并入的章末尾巴），上下文按它算一次
  const candidateMap = new Map(candidates.map((p) => [p.id, p]));
  const quota = takeWithinParagraphQuota(
    buildChunks(candidates, options.chunkSize, (p) => p.text)[0]!
      .paragraphIds.map((id) => candidateMap.get(id))
      .filter((p): p is Paragraph => Boolean(p)),
    options.maxParagraphs,
  );
  const upper = absorbShortTail(quota, candidates, options.maxParagraphs, options.chunkSize);
  const entitiesOf = memoizeChunkEntities(book);
  const state: ChunkState = {
    book,
    language: targetLanguage,
    options,
    allParagraphs,
    indexById,
    progress,
    basePayload,
    context: await loadChunkContext(
      book,
      chapter,
      targetLanguage,
      options,
      allParagraphs,
      upper,
      indexById.get(upper[0]!.id) ?? 0,
      entitiesOf,
    ),
    tightening: {
      tailDropped: 0,
      contextBeforeDropped: 0,
      memoriesDropped: 0,
      descriptionBudget: CHUNK_DESCRIPTION_BUDGET,
    },
    entitiesOf,
  };

  // 再按整个响应的字节预算收口
  const reachesEnd = upper.length === candidates.length;
  const chunk = selectWithinByteBudget(state, quota, upper, reachesEnd);
  // 被字节预算裁短、上下文又占了预算的一大半：收紧上下文后重新装段落
  const fitted = paragraphCount(chunk);
  if (fitted < upper.length && tightenContext(state, upper.slice(0, fitted))) {
    return selectWithinByteBudget(state, quota, upper, reachesEnd);
  }
  return chunk;
}

/**
 * 提交结果里顺带返回下一块（return_next_chunk）：省掉「提交 → 等结果 → 再取块」里的一次往返。
 * 取块发生在写入之后（同一本书的写入按顺序执行，这里仍在这一次提交之内），所以衔接的前文
 * 就是刚提交的译文；让 Agent 自己并行预取做不到这一点，读到的是提交之前的状态。
 * 有段落提交失败时不带：下一块会从失败的段落重新开始，Agent 应当先改正它们。
 * 字节预算算的是整个响应，所以先扣掉提交结果本身的体积。
 */
async function attachNextChunk(
  args: Record<string, unknown>,
  ctx: AgentMcpExecutionContext,
  result: Record<string, unknown> & { book_id: string; chapter_id: string },
  hasFailedItems: boolean,
): Promise<Record<string, unknown>> {
  if (hasFailedItems) {
    return { ...result, next_chunk: null, next_chunk_omitted_reason: 'FAILED_ITEMS' };
  }
  const raw = args.next_chunk_options;
  const options =
    raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  // 下一块本身的体积会顶替这里占位的空对象
  const overhead = jsonByteLength({ ...result, next_chunk: {} }) - jsonByteLength({});
  try {
    const chunk = await buildTranslationChunk(
      {
        compact: true,
        ...options,
        book_id: result.book_id,
        chapter_id: result.chapter_id,
        // 提交结果本身很大（警告多）时也至少按下限取一块，不让差值变成 0 或负数后回落到默认预算
        max_response_bytes: Math.max(
          MIN_RESPONSE_BYTE_BUDGET,
          parseByteBudget(options.max_response_bytes) - overhead,
        ),
      },
      ctx,
    );
    if (!isAgentMcpToolError(chunk)) return { ...result, next_chunk: chunk };
  } catch (error) {
    // 译文已经保存：取块出错不能让整个提交看起来失败，否则 Agent 会重复提交
    console.warn('[agent-mcp] 提交后取下一块失败', error);
  }
  return { ...result, next_chunk: null, next_chunk_omitted_reason: 'UNAVAILABLE' };
}

/**
 * 本章里这次提交之外的已译段落少于这么多时，机械校验看引号写法再参照上一章：
 * 新章节的第一块还没有本章的译文可比。
 */
const QUOTE_REFERENCE_MIN_PARAGRAPHS = 20;

/** 一条写入对应的译文：追加的新版本，或就地改写后的文字 */
function submittedText(edit: ParagraphTranslationEdit): string {
  if (edit.type === 'append') return edit.translation.translation;
  return edit.type === 'update' ? edit.text : '';
}

/**
 * 写入之后对这次提交的译文做机械校验（符号、引号、破折号、译名、残留假名），结果作为警告返回。
 * 只是提醒：译文已经保存，校验出错也不能让提交看起来失败。
 */
async function reviewSubmission(
  book: Novel,
  chapter: Chapter,
  language: AppLocale,
  edits: readonly ParagraphTranslationEdit[],
  updatedParagraphs: readonly Paragraph[],
): Promise<string[]> {
  try {
    const batch: SubmittedTranslation[] = edits.map((edit) => ({
      id: edit.paragraphId,
      original: edit.originalText,
      translation: submittedText(edit),
    }));
    const submittedIds = new Set(batch.map((item) => item.id));
    const reference = updatedParagraphs.filter(
      (paragraph) =>
        !submittedIds.has(paragraph.id) && isTranslatedForLanguage(paragraph, language),
    );
    if (reference.length < QUOTE_REFERENCE_MIN_PARAGRAPHS) {
      const previous = listChaptersBefore(book, chapter.id).at(-1);
      if (previous) reference.push(...(await loadChapterParagraphs(previous)));
    }
    return reviewSubmittedTranslations(batch, {
      referenceParagraphs: reference,
      language,
      terms: book.terminologies ?? [],
      characters: book.characterSettings ?? [],
    });
  } catch (error) {
    console.warn('[agent-mcp] 提交后的机械校验失败', error);
    return [];
  }
}

async function executeSubmitTranslations(
  args: Record<string, unknown>,
  ctx: AgentMcpExecutionContext,
) {
  const resolved = resolveBookAndChapterFromArgs(args, ctx);
  if (!resolved.ok) return resolved.error;
  if (!Array.isArray(args.paragraphs) || args.paragraphs.length === 0) {
    return agentMcpError('EMPTY_PARAGRAPH_LIST', 'paragraphs must be a non-empty array.');
  }

  const { book, chapter, targetLanguage } = resolved;
  const writeMode: AgentMcpWriteMode =
    args.write_mode === 'overwrite' || args.write_mode === 'append'
      ? args.write_mode
      : ctx.defaultWriteMode;
  const externalModelId = buildExternalTranslationModelId(
    ctx.channel,
    typeof args.model_label === 'string' ? args.model_label : undefined,
  );

  const allParagraphs = await loadChapterParagraphs(chapter);
  const paragraphById = new Map(allParagraphs.map((p) => [p.id, p]));
  const allowedIds = new Set(paragraphById.keys());
  const seenIds = new Set<string>();
  const failedItems: FailedBatchItem[] = [];
  const warnings: string[] = [];
  const edits: ParagraphTranslationEdit[] = [];

  for (let i = 0; i < args.paragraphs.length; i++) {
    const parsed = parseSingleSubmissionItem(args.paragraphs[i], i, {
      paragraphById,
      allowedIds,
      seenIds,
      enablePrefixValidation: book.enableOriginalTextValidation === true,
      writeMode,
      targetLanguage,
      externalModelId,
      warnings,
    });
    if (parsed.failure) failedItems.push(parsed.failure);
    if (parsed.edit) edits.push(parsed.edit);
  }

  const booksStore = useBooksStore();
  let updatedParagraphs = allParagraphs;
  if (edits.length > 0) {
    updatedParagraphs = await booksStore.editParagraphTranslations(
      book.id,
      chapter.id,
      targetLanguage,
      edits,
      targetLanguage,
    );
    warnings.push(
      ...(await reviewSubmission(book, chapter, targetLanguage, edits, updatedParagraphs)),
    );
  }

  let chapterTitleUpdated = false;
  const titleTranslation = readTrimmedString(args.chapter_title_translation);
  if (titleTranslation) {
    await persistChapterTitleTranslation(
      book.id,
      chapter,
      targetLanguage,
      titleTranslation,
      externalModelId,
      true,
    );
    chapterTitleUpdated = true;
  }

  const progress = countChapterProgress(updatedParagraphs, targetLanguage);
  const result = {
    book_id: book.id,
    chapter_id: chapter.id,
    target_language: targetLanguage,
    write_mode: writeMode,
    model_id: externalModelId,
    saved_count: edits.length,
    failed_items: failedItems,
    warnings,
    chapter_title_updated: chapterTitleUpdated,
    chapter_total_count: progress.total,
    chapter_translated_count: progress.translated,
    remaining_untranslated_count: progress.remainingUntranslated,
    next_cursor: progress.firstUntranslatedIndex,
  };
  return args.return_next_chunk === true
    ? attachNextChunk(args, ctx, result, failedItems.length > 0)
    : result;
}

export const agentMcpTranslationTools: AgentMcpToolSpec[] = [
  {
    name: 'get_translation_chunk',
    description:
      'Fetch the next chunk of paragraphs to translate or review, bundled with preceding translated context (context_before; for the first chunk of a chapter, previous_chapter_tail carries the end of the previous chapter instead), recent_chapter_titles for title formatting (the last 3 translated titles; when the title of this chapter has a form none of them has, such as an interlude, side story, prologue or epilogue, similar_chapter_titles adds up to 2 earlier translated titles of that same form), style_hints (first chunk only: counts of the quote, dash, ellipsis, dialogue-final period, digit and space styles in up to 200 existing translations of this and the previous 5 chapters; follow the dominant style unless special_instructions say otherwise; omitted when fewer than 10 translated paragraphs exist), matched terms and characters (a character found only through a name or alias it shares with other characters, such as a family name, carries ambiguous_match with those spellings and no description: the text may mean one of the others; plus possible_terms / possible_characters: near matches where the source spelling differs slightly, e.g. a typo; they carry only id, name, translation, sex for characters, and text_in_source showing the spelling; confirm before applying and read the full entry with list_terms / list_characters; descriptions of matched entries are cut to at most 150 characters, less when many entries match, so that together they stay around 600 characters, and marked description_truncated: true; read the full text with list_terms / list_characters before rewriting a description), repeated_passages (paragraphs of this chunk whose source text also appears, already translated, earlier in this chapter or in the previous 30 chapters, such as flashbacks and callbacks, with that earlier translation; only exact repeats with 10+ characters of text, punctuation not counted; a short line under 24 characters is left out when its two most recent earlier translations differ, since its wording follows the context; search_paragraphs is still needed for older or merely similar lines), relevant memories (those whose recorded source spelling, written on its own in the memory such as "ヴァシリ殿 → …", occurs in this chunk or in the chapter title, plus semantically related ones; at most 8), special instructions, target language, and continuation cursor (next_cursor: in mode all the paragraph after this chunk; in mode untranslated the earliest untranslated paragraph, which is the start of this chunk until it is submitted, so after submitting call again without cursor, or use return_next_chunk of submit_translations). A chunk holds at most 60 paragraphs and about 4000 source characters by default, sized to be translated and submitted in one submit_translations call; a paragraph with 8 or fewer characters of text (punctuation not counted), such as a short interjection or a symbol-only line, counts as half a paragraph. The whole JSON response is also kept within max_response_bytes (default 9000 UTF-8 bytes, below the roughly 10 KiB some clients show inline before saving a result to a file): the context above is placed first and the paragraphs fill the rest, so a first chunk with many characters holds fewer paragraphs and compact follow-up chunks hold more; only terms and characters that occur in the returned paragraphs count against the budget. When that context would take more than 55% of the budget and so squeeze out paragraphs, it is tightened, largest part first: previous_chapter_tail and context_before lose their farthest paragraphs (one always stays), memories lose the lowest ranked (2 always stay) and descriptions get shorter; context_trimmed then reports previous_chapter_tail_omitted, context_before_omitted, memories_omitted (counts) and descriptions_shortened, and search_memories, get_chapter_paragraphs or list_characters give the rest when needed. When the rest of the chapter after a chunk is at most a quarter of the paragraph limit, the combined chunk stays within 1.25 times the character budget and the response within 5% over max_response_bytes, it is folded in, so the last chunk can run over; when only a few paragraphs (at most 8) would otherwise be left for a final chunk, they are folded in up to 12% over max_response_bytes. has_more tells whether another chunk follows this one; completed is true only when the call returned no paragraphs (nothing left in this mode), so always process the returned paragraphs first.',
    category: 'translation',
    permission: 'read_only',
    readOnlyHint: true,
    requiresBookStore: true,
    inputSchema: {
      type: 'object',
      properties: {
        book_id: {
          type: 'string',
          description: 'Target book ID (optional if a book is currently open).',
        },
        chapter_id: { type: 'string', description: 'Target chapter ID.' },
        mode: {
          type: 'string',
          enum: ['untranslated', 'all'],
          description:
            'untranslated (default) returns only untranslated paragraphs; all returns all non-empty paragraphs.',
        },
        cursor: {
          type: 'number',
          description:
            'Starting original paragraph index in the chapter (default 0). For untranslated mode, omit cursor after submitting translations to resume from the earliest remaining untranslated paragraph.',
        },
        chunk_size: {
          type: 'number',
          description:
            'Optional source-character budget for this chunk (defaults to the book translationChunkSize, capped at 4000).',
        },
        max_paragraphs: {
          type: 'number',
          description:
            'Maximum paragraphs in this chunk (default 60, max 200; paragraphs with 8 or fewer characters of text count as half); the chunk ends at whichever of this and chunk_size is reached first. A short remainder (at most a quarter of this many paragraphs, and the combined chunk within 1.25 times the character budget) is folded into the chunk instead of becoming a tiny extra one. Lower it if responses get truncated by your client.',
        },
        context_before: {
          type: 'number',
          description:
            'Number of already-translated preceding paragraphs to include for continuity (default 3, max 10). Also the number of paragraphs taken from the end of the previous chapter when this chapter has none yet; 0 disables both.',
        },
        task_type: {
          type: 'string',
          enum: ['translation', 'polish', 'proofreading'],
          description: 'Which special instruction set to resolve (default translation).',
        },
        max_response_bytes: {
          type: 'number',
          description:
            'Size budget for the whole JSON response in UTF-8 bytes (default 9000, min 2000). Chinese and Japanese text takes 3 bytes per character. Raise it if your client shows larger tool results inline, lower it if responses still get saved to a file.',
        },
        include_descriptions: {
          type: 'boolean',
          description:
            'Include the (possibly shortened) descriptions of matched terms and characters (default true; compact never includes them). Set false to keep a first chunk small when your client stores large responses in a file; translation, sex, speaking_style and aliases are always included.',
        },
        compact: {
          type: 'boolean',
          description:
            'Smaller response for follow-up chunks of a chapter you already started (default false): omits what the first chunk already gave (recent_chapter_titles, similar_chapter_titles, style_hints, chapter_title_original / chapter_title_translation, target_language, enable_original_text_validation, mode) and the descriptions of terms and characters. Also usable for the first chunk of the next chapter when you translate several chapters of the same book in a row: a chunk with no translated paragraph before it keeps chapter_title_original / chapter_title_translation and previous_chapter_tail. Since it carries no descriptions, leave it off for the first chunk of a chapter that switches point of view or introduces many new characters. It leaves out context_before, matched_terms, matched_characters, possible_terms, possible_characters, repeated_passages and memories when empty, previous_chapter_tail when null and special_instructions when empty: a missing field means there is none. Characters keep sex, speaking_style and aliases, so one who first appears in a later chunk still comes with a voice. Paragraphs, progress counts, has_more, completed and next_cursor are always present.',
        },
      },
      required: ['chapter_id'],
    },
    execute: buildTranslationChunk,
  },
  {
    name: 'submit_translations',
    description:
      'Validate and persist a batch of paragraph translations (and optional chapter title translation) to the local library, refreshing the live UI immediately. Submit one chunk from get_translation_chunk per call (at most 60 paragraphs by default); send calls one after another, waiting for each result. After saving, each submitted translation is checked mechanically and the findings come back in warnings as "Paragraph <id>: ..." lines (at most 10 paragraphs listed): decorative symbols, 【】 or repeated ・ of the source missing; dialogue quotes dropped, or 「」 written differently from most earlier translations of this chapter (or the previous one); a dash or quotation marks the source does not have; unbalanced quotes or brackets; runs of kana left in the translation; and a term or character name in the source whose recorded translation (any alias, name part or listed alternative counts) is not in the translation. These are hints, not errors: the translations are saved either way. Check each one during review, fix real mistakes with write_mode overwrite and ignore those that are intended (a name deliberately replaced by a pronoun, for example). Set return_next_chunk to true to get the next chunk back in the same result (as next_chunk, in the compact form of get_translation_chunk), which saves one round trip per chunk: it is read after the write, so its context_before already holds the translations just submitted. Do not fetch the next chunk in parallel with the submission instead: a parallel read can see the chapter as it was before the write. Submissions to the same book are applied one at a time, so parallel calls gain nothing; get_translation_chunk is read-only, so the next chunk can be fetched while a review correction (write_mode overwrite) is being saved.',
    category: 'translation',
    permission: 'translate_and_edit',
    readOnlyHint: false,
    requiresBookStore: true,
    serializeWritesPerBook: true,
    inputSchema: {
      type: 'object',
      properties: {
        book_id: {
          type: 'string',
          description: 'Target book ID (optional if a book is currently open).',
        },
        chapter_id: { type: 'string', description: 'Target chapter ID.' },
        paragraphs: {
          type: 'array',
          description: 'Translated paragraph items.',
          items: {
            type: 'object',
            properties: {
              paragraph_id: { type: 'string' },
              translated_text: { type: 'string' },
              original_text_prefix: {
                type: 'string',
                description:
                  'Required when book.enableOriginalTextValidation is true (leading 3-20 chars of original paragraph).',
              },
            },
            required: ['paragraph_id', 'translated_text'],
          },
        },
        write_mode: {
          type: 'string',
          enum: ['append', 'overwrite'],
          description:
            'append adds a new translation version and selects it (default); overwrite revises the currently selected version in place (falls back to append if untranslated). Use overwrite to correct a translation you submitted earlier in the same task, so the draft does not use up one of the 5 versions kept per paragraph; for polishing or proofreading existing translations keep the default unless the user asks to overwrite.',
        },
        model_label: {
          type: 'string',
          description:
            'Optional external model/agent label (e.g. "claude-opus-4", "gemini-2.5-pro").',
        },
        chapter_title_translation: {
          type: 'string',
          description: 'Optional translated title for this chapter.',
        },
        return_next_chunk: {
          type: 'boolean',
          description:
            'Also return the next chunk of this chapter as next_chunk (default false): by default the earliest remaining untranslated paragraphs, with compact: true. When nothing is left, next_chunk has completed: true and no paragraphs. When any paragraph of this submission failed, next_chunk is null and next_chunk_omitted_reason is "FAILED_ITEMS": correct and resubmit the failed paragraphs first. The byte budget (max_response_bytes, default 9000) covers this whole result including next_chunk. Review the chunk you just submitted before translating next_chunk; corrections go through write_mode overwrite as usual.',
        },
        next_chunk_options: {
          type: 'object',
          description:
            'Arguments for the chunk returned by return_next_chunk, same names and meaning as in get_translation_chunk: mode, cursor, chunk_size, max_paragraphs, context_before, task_type, max_response_bytes, include_descriptions, compact (default true here). For polishing or proofreading pass mode "all", the next_cursor of the chunk you are submitting as cursor, and task_type.',
          properties: {
            mode: { type: 'string', enum: ['untranslated', 'all'] },
            cursor: { type: 'number' },
            chunk_size: { type: 'number' },
            max_paragraphs: { type: 'number' },
            context_before: { type: 'number' },
            task_type: { type: 'string', enum: ['translation', 'polish', 'proofreading'] },
            max_response_bytes: { type: 'number' },
            include_descriptions: { type: 'boolean' },
            compact: { type: 'boolean' },
          },
        },
      },
      required: ['chapter_id', 'paragraphs'],
    },
    execute: executeSubmitTranslations,
  },
  {
    name: 'get_chapter_paragraphs',
    description:
      'Read paragraphs from a chapter by index range or keyword filter, including current translation and optional translation history. Use skip_empty=true to ignore blank lines and from_end=true to read the end of a chapter.',
    category: 'translation',
    permission: 'read_only',
    readOnlyHint: true,
    requiresBookStore: true,
    inputSchema: {
      type: 'object',
      properties: {
        book_id: {
          type: 'string',
          description: 'Target book ID (optional if a book is currently open).',
        },
        chapter_id: { type: 'string', description: 'Target chapter ID.' },
        start_index: {
          type: 'number',
          description:
            'Starting paragraph index (default 0); pass next_start_index to continue. Ignored when from_end is true.',
        },
        limit: {
          type: 'number',
          description: 'Maximum paragraphs to return (default 50, max 200).',
        },
        keyword: {
          type: 'string',
          description: 'Optional case-insensitive substring filter on original or translation.',
        },
        fuzzy: FUZZY_PROPERTY,
        skip_empty: {
          type: 'boolean',
          description:
            'Skip blank paragraphs so that limit counts only paragraphs with text (default false).',
        },
        from_end: {
          type: 'boolean',
          description:
            'Return the last `limit` paragraphs of the chapter, still in reading order (default false).',
        },
        include_history: {
          type: 'boolean',
          description: 'Include all stored translation versions per paragraph (default false).',
        },
      },
      required: ['chapter_id'],
    },
    execute: async (args, ctx) => {
      const resolved = resolveBookAndChapterFromArgs(args, ctx);
      if (!resolved.ok) return resolved.error;
      const { book, chapter, targetLanguage } = resolved;

      const limit = parseLimit(args.limit, 50, 200);
      const keyword = readTrimmedString(args.keyword).toLowerCase();
      const includeHistory = args.include_history === true;
      const skipEmpty = args.skip_empty === true;
      const fromEnd = args.from_end === true;
      const startIndex = fromEnd ? 0 : parseNonNegativeInt(args.start_index, 0);

      const allParagraphs = await loadChapterParagraphs(chapter);
      // 模糊过滤一次算出命中的段落；精确过滤逐段判断
      const fuzzyHits =
        keyword && args.fuzzy === true
          ? new Set(
              fuzzyMatchIndexes(
                allParagraphs,
                (p) => [p.text, getLanguageTranslation(p, targetLanguage)?.translation ?? ''],
                keyword,
              ),
            )
          : null;
      // 先找出范围内符合条件的段落序号，再按方向截取
      const candidates: number[] = [];
      for (let i = startIndex; i < allParagraphs.length; i++) {
        const p = allParagraphs[i]!;
        if (skipEmpty && isEmptyParagraph(p.text)) continue;
        if (fuzzyHits) {
          if (!fuzzyHits.has(i)) continue;
        } else if (keyword) {
          const translation = getLanguageTranslation(p, targetLanguage)?.translation ?? '';
          if (
            !p.text.toLowerCase().includes(keyword) &&
            !translation.toLowerCase().includes(keyword)
          )
            continue;
        }
        candidates.push(i);
      }
      const selected = fromEnd ? candidates.slice(-limit) : candidates.slice(0, limit);
      const hasMore = candidates.length > selected.length;

      return {
        book_id: book.id,
        chapter_id: chapter.id,
        target_language: targetLanguage,
        total_paragraphs: allParagraphs.length,
        paragraphs: selected.map((i) => {
          const p = allParagraphs[i]!;
          const current = getLanguageTranslation(p, targetLanguage);
          return {
            index: i,
            id: p.id,
            text: p.text,
            selected_translation: current
              ? {
                  id: current.id,
                  translation: current.translation,
                  ai_model_id: current.aiModelId,
                }
              : null,
            ...(includeHistory
              ? {
                  translations: p.translations.map((tr) => ({
                    id: tr.id,
                    language: tr.language ?? 'zh-CN',
                    translation: tr.translation,
                    ai_model_id: tr.aiModelId,
                  })),
                }
              : {}),
          };
        }),
        has_more: hasMore,
        // 向后读时给出下一次的起点；从末尾读时更早的内容用 start_index 自行指定
        next_start_index: hasMore && !fromEnd ? selected[selected.length - 1]! + 1 : null,
      };
    },
  },
  {
    name: 'update_chapter_title',
    description: 'Update the translated title of a chapter in the book target language.',
    category: 'translation',
    permission: 'translate_and_edit',
    readOnlyHint: false,
    requiresBookStore: true,
    serializeWritesPerBook: true,
    inputSchema: {
      type: 'object',
      properties: {
        book_id: {
          type: 'string',
          description: 'Target book ID (optional if a book is currently open).',
        },
        chapter_id: { type: 'string', description: 'Target chapter ID.' },
        title_translation: { type: 'string', description: 'Translated chapter title.' },
        model_label: { type: 'string', description: 'Optional external model/agent label.' },
      },
      required: ['chapter_id', 'title_translation'],
    },
    execute: async (args, ctx) => {
      const resolved = resolveBookAndChapterFromArgs(args, ctx);
      if (!resolved.ok) return resolved.error;
      const titleTranslation = readTrimmedString(args.title_translation);
      if (!titleTranslation) {
        return agentMcpError('INVALID_ARGS', 'title_translation must be non-empty.');
      }

      const { book, chapter, targetLanguage } = resolved;
      const externalModelId = buildExternalTranslationModelId(
        ctx.channel,
        typeof args.model_label === 'string' ? args.model_label : undefined,
      );

      await persistChapterTitleTranslation(
        book.id,
        chapter,
        targetLanguage,
        titleTranslation,
        externalModelId,
        false,
      );

      return {
        book_id: book.id,
        chapter_id: chapter.id,
        title_original: titleOriginal(chapter.title),
        title_translation: titleTranslation,
        model_id: externalModelId,
      };
    },
  },
];
