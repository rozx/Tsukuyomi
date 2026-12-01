import { reviewChapterSubmission } from 'src/services/agent-base/translation-checks';
import { agentErrorMessage, localizedErrorCode } from 'src/utils/localized-error';
import { toolDefinition } from 'src/services/agent-base/tool-descriptions';
import { describeTool } from 'src/services/agent-base/tool-descriptions';
import { agentText, translateText } from 'src/i18n/translate';
import type { ToolDefinition, ToolContext } from './types';
import type { AIProcessingStore } from 'src/services/ai/tasks/utils/task-types';
import { BookService } from 'src/services/book-service';
import { ChapterContentService } from 'src/services/chapter-content-service';
import { ChapterService } from 'src/services/chapter-service';
import type { Chapter, Novel, Paragraph } from 'src/models/novel';
import { TRANSLATION_BATCH_LIMITS } from 'src/services/ai/constants';
import { TodoListService } from 'src/services/todo-list-service';
import type { AppLocale } from 'src/models/locale';
import {
  validateTranslationSubmission,
  type SubmissionFailure,
  type SubmissionValidationResult,
  type SubmissionWarning,
} from 'src/services/agent-base/translation-submission';

// ============ Types ============

type BatchErrorCode =
  | 'EMPTY_PARAGRAPH_LIST'
  | 'BATCH_SIZE_EXCEEDED'
  | 'EMPTY_PARAGRAPH_ITEM'
  | 'MISSING_PARAGRAPH_ID'
  | 'INVALID_PARAGRAPH_ID'
  | 'LEGACY_INDEX_REJECTED'
  | 'MISSING_TRANSLATION'
  | 'DUPLICATE_PARAGRAPHS'
  | 'OUT_OF_RANGE_PARAGRAPHS'
  | 'MISSING_ORIGINAL_TEXT_PREFIX'
  | 'ORIGINAL_TEXT_PREFIX_TOO_SHORT'
  | 'ORIGINAL_TEXT_PREFIX_TOO_LONG'
  | 'ORIGINAL_TEXT_PREFIX_MISMATCH'
  | 'ALL_PARAGRAPHS_FAILED'
  | 'PARAM_VALIDATION_FAILED';

/** 批次整体结果码（非错误，用于表示处理结果状态） */
type BatchResultCode = 'PARTIAL_SUCCESS';

interface InvalidBatchItem {
  index: number;
  reason: BatchErrorCode;
  paragraph_id?: string;
}

interface FailedParagraphItem {
  paragraph_id: string;
  error_code: BatchErrorCode;
  error: string;
}

// ============ Constants ============

const MAX_BATCH_SIZE = TRANSLATION_BATCH_LIMITS.normal;
const MAX_BATCH_SIZE_WITH_TOLERANCE = TRANSLATION_BATCH_LIMITS.withTolerance;
const MAX_BATCH_SIZE_DOUBLE = TRANSLATION_BATCH_LIMITS.remaining;

// 错误消息常量
function createBatchMessages() {
  return {
    MISSING_PARAGRAPH_ID: agentText('aiBatchFeedback.MISSING_PARAGRAPH_ID'),
    INVALID_PARAGRAPH_ID: agentText('aiBatchFeedback.INVALID_PARAGRAPH_ID'),
    LEGACY_INDEX_REJECTED: agentText('aiBatchFeedback.LEGACY_INDEX_REJECTED'),
    EMPTY_PARAGRAPH_LIST: agentText('aiBatchFeedback.EMPTY_PARAGRAPH_LIST'),
    BATCH_SIZE_EXCEEDED: (current: number, max: number) =>
      agentText('aiBatchFeedback.BATCH_SIZE_EXCEEDED', {
        max: max,
        current: current,
      }),
    BATCH_SIZE_TOLERANCE_WARNING: (current: number, max: number, allowedMax: number) =>
      agentText('aiBatchFeedback.BATCH_SIZE_TOLERANCE_WARNING', {
        current: current,
        max: max,
        allowedMax: allowedMax,
      }),
    BATCH_SIZE_DOUBLE_WARNING: (
      current: number,
      max: number,
      allowedMax: number,
      remainingCount: number,
    ) =>
      agentText('aiBatchFeedback.BATCH_SIZE_DOUBLE_WARNING', {
        current: current,
        max: max,
        remainingCount: remainingCount,
        allowedMax: allowedMax,
        value4: allowedMax,
      }),
    EMPTY_PARAGRAPH_ITEM: (index: number) =>
      agentText('aiBatchFeedback.EMPTY_PARAGRAPH_ITEM', { index: index + 1 }),
    INVALID_PARAGRAPH: (index: number, error: string) =>
      agentText('aiBatchFeedback.INVALID_PARAGRAPH', {
        index: index + 1,
        error: error,
      }),
    MISSING_TRANSLATION: (index: number) =>
      agentText('aiBatchFeedback.MISSING_TRANSLATION', { index: index + 1 }),
    MISSING_ORIGINAL_TEXT_PREFIX: (paragraphId: string) =>
      agentText('aiBatchFeedback.MISSING_ORIGINAL_TEXT_PREFIX', {
        paragraphId: paragraphId,
      }),
    ORIGINAL_TEXT_PREFIX_TOO_SHORT: (paragraphId: string, minLength: number) =>
      agentText('aiBatchFeedback.ORIGINAL_TEXT_PREFIX_TOO_SHORT', {
        paragraphId: paragraphId,
        minLength: minLength,
      }),
    ORIGINAL_TEXT_PREFIX_TOO_LONG: (paragraphId: string, maxLength: number) =>
      agentText('aiBatchFeedback.ORIGINAL_TEXT_PREFIX_TOO_LONG', {
        paragraphId: paragraphId,
        maxLength: maxLength,
      }),
    ORIGINAL_TEXT_PREFIX_MISMATCH: (paragraphId: string, prefix: string) =>
      agentText('aiBatchFeedback.ORIGINAL_TEXT_PREFIX_MISMATCH', {
        paragraphId: paragraphId,
        prefix: prefix,
      }),
    DUPLICATE_PARAGRAPHS: (ids: string[]) =>
      agentText('aiBatchFeedback.DUPLICATE_PARAGRAPHS', { ids: ids.join(', ') }),
    OUT_OF_RANGE_PARAGRAPHS: (ids: string[], count: number) =>
      agentText('aiBatchFeedback.OUT_OF_RANGE_PARAGRAPHS', {
        ids: ids.slice(0, 5).join(', '),
        extra: count > 5 ? agentText('aiBatchFeedback.COUNT_REMAINING', { count }) : '',
      }),
    PARAGRAPH_ID_AUTO_CORRECTED: (originalId: string, correctedId: string, distance: number) =>
      agentText('aiBatchFeedback.PARAGRAPH_ID_AUTO_CORRECTED', {
        originalId: originalId,
        correctedId: correctedId,
        distance: distance,
      }),
    PARAGRAPH_ID_AMBIGUOUS_CANDIDATES: (
      originalId: string,
      distance: number,
      candidateIds: string[],
    ) =>
      agentText('aiBatchFeedback.PARAGRAPH_ID_AMBIGUOUS_CANDIDATES', {
        originalId: originalId,
        distance: distance,
        candidateIds: candidateIds.join(', '),
      }),
    MISSING_QUOTE_SYMBOLS: (paragraphId: string, missingTypes: string[]) =>
      agentText('aiBatchFeedback.MISSING_QUOTE_SYMBOLS', {
        paragraphId: paragraphId,
        missingTypes: missingTypes.join(' '),
      }),
    TRANSLATION_DUPLICATE: (count: number) =>
      agentText('aiBatchFeedback.TRANSLATION_DUPLICATE', { count: count }),
    TRANSLATION_LENGTH_SHORT: (paragraphId: string, percentage: number) =>
      agentText('aiBatchFeedback.TRANSLATION_LENGTH_SHORT', {
        paragraphId: paragraphId,
        percentage: percentage,
      }),
    TRANSLATION_LENGTH_LONG: (paragraphId: string, percentage: number) =>
      agentText('aiBatchFeedback.TRANSLATION_LENGTH_LONG', {
        paragraphId: paragraphId,
        percentage: percentage,
      }),
    AI_STORE_NOT_INITIALIZED: agentText('aiBatchFeedback.AI_STORE_NOT_INITIALIZED'),
    TASK_ID_MISSING: agentText('aiBatchFeedback.TASK_ID_MISSING'),
    TASK_NOT_FOUND: (taskId: string) =>
      agentText('aiBatchFeedback.TASK_NOT_FOUND', { taskId: taskId }),
    TASK_STATUS_INVALID: (currentStatus: string | undefined) =>
      agentText('aiBatchFeedback.TASK_STATUS_INVALID', {
        currentStatus: currentStatus || agentText('aiBatchFeedback.UNSET'),
      }),
    TASK_TYPE_MISSING: (taskId: string) =>
      agentText('aiBatchFeedback.TASK_TYPE_MISSING', { taskId: taskId }),
    TASK_TYPE_UNSUPPORTED: (taskType: string) =>
      agentText('aiBatchFeedback.TASK_TYPE_UNSUPPORTED', { taskType: taskType }),
    BOOK_NOT_FOUND: (bookId: string) =>
      agentText('aiBatchFeedback.BOOK_NOT_FOUND', { bookId: bookId }),
    BOOK_NO_VOLUMES: agentText('aiBatchFeedback.BOOK_NO_VOLUMES'),
    CHAPTER_NOT_FOUND: (chapterId: string) =>
      agentText('aiBatchFeedback.CHAPTER_NOT_FOUND', { chapterId: chapterId }),
    PARAGRAPH_NOT_FOUND: (ids: string[]) =>
      agentText('aiBatchFeedback.PARAGRAPH_NOT_FOUND', { ids: ids.join(', ') }),
    EMPTY_PARAGRAPH_CANNOT_TRANSLATE: (ids: string[]) =>
      agentText('aiBatchFeedback.EMPTY_PARAGRAPH_CANNOT_TRANSLATE', {
        ids: ids.join(', '),
      }),
    BOOK_ID_MISSING: agentText('aiBatchFeedback.BOOK_ID_MISSING'),
    AI_MODEL_ID_MISSING: agentText('aiBatchFeedback.AI_MODEL_ID_MISSING'),
    CHAPTER_ID_MISSING: agentText('aiBatchFeedback.CHAPTER_ID_MISSING'),
    PARAM_VALIDATION_FAILED: agentText('aiBatchFeedback.PARAM_VALIDATION_FAILED'),
    PARTIAL_SUCCESS_SUMMARY: (acceptedCount: number, failedCount: number) =>
      agentText('aiBatchFeedback.PARTIAL_SUCCESS_SUMMARY', {
        acceptedCount: acceptedCount,
        failedCount: failedCount,
      }),
    ALL_PARAGRAPHS_FAILED: agentText('aiBatchFeedback.ALL_PARAGRAPHS_FAILED'),
    BATCH_PROCESS_ERROR: (errorMsg: string) =>
      agentText('aiBatchFeedback.BATCH_PROCESS_ERROR', { errorMsg: errorMsg }),
    PROCESSED: (count: number) => agentText('aiBatchFeedback.PROCESSED', { count: count }),
    QUOTE_OPEN: (symbol: string, accepted: string) =>
      agentText('aiBatchFeedback.QUOTE_OPEN', { symbol, accepted }),
    QUOTE_CLOSE: (symbol: string, accepted: string) =>
      agentText('aiBatchFeedback.QUOTE_CLOSE', { symbol, accepted }),
    ASCII_QUOTE_PAIR: agentText('aiBatchFeedback.ASCII_QUOTE_PAIR'),
    CORRECTION_PREFIX_MISSING: (originalId: string, candidateId: string, distance: number) =>
      agentText('aiBatchFeedback.CORRECTION_PREFIX_MISSING', {
        originalId,
        candidateId,
        distance,
      }),
    ID_NOTE: agentText('aiBatchFeedback.ID_NOTE'),
    NOTE_SEPARATOR: agentText('aiBatchFeedback.NOTE_SEPARATOR'),
    NOTE_SUFFIX: agentText('aiBatchFeedback.NOTE_SUFFIX'),
    UNKNOWN_ERROR: agentText('aiBatchFeedback.UNKNOWN_ERROR'),
  };
}
type BatchMessages = ReturnType<typeof createBatchMessages>;

interface BuildErrorResponseOptions {
  errorCode?: string | undefined;
  invalidItems?: InvalidBatchItem[] | undefined;
  invalidParagraphIds?: string[] | undefined;
  warning?: string | undefined;
  note?: string | undefined;
  errors?: string[] | undefined;
  warnings?: string[] | undefined;
  failedParagraphs?: FailedParagraphItem[] | undefined;
}

/** 将非空数组字段写入 payload（空数组/undefined 则跳过） */
function assignNonEmptyArray<T>(
  payload: Record<string, unknown>,
  key: string,
  value: T[] | undefined,
): void {
  if (value && value.length > 0) {
    payload[key] = value;
  }
}

/** 将非空字符串字段写入 payload（空字符串/undefined 则跳过） */
function assignTruthyString(
  payload: Record<string, unknown>,
  key: string,
  value: string | undefined,
): void {
  if (value) {
    payload[key] = value;
  }
}

function buildErrorResponse(error: string, options?: BuildErrorResponseOptions): string {
  const payload: Record<string, unknown> = { success: false, error };
  if (!options) {
    return JSON.stringify(payload);
  }

  assignTruthyString(payload, 'error_code', options.errorCode);
  assignNonEmptyArray(payload, 'invalid_items', options.invalidItems);
  assignNonEmptyArray(payload, 'invalid_paragraph_ids', options.invalidParagraphIds);
  assignTruthyString(payload, 'warning', options.warning);
  assignTruthyString(payload, 'note', options.note);
  assignNonEmptyArray(payload, 'errors', options.errors);
  assignNonEmptyArray(payload, 'warnings', options.warnings);
  assignNonEmptyArray(payload, 'failed_paragraphs', options.failedParagraphs);

  return JSON.stringify(payload);
}

// ============ Status Validation ============

/**
 * 验证任务当前状态是否为 'working'
 */
function validateTaskStatus(
  aiProcessingStore: AIProcessingStore | undefined,
  taskId: string | undefined,
  messages: BatchMessages,
): { valid: boolean; error?: string; errorCode?: string; currentStatus?: string | undefined } {
  if (!aiProcessingStore) {
    return {
      valid: false,
      error: messages.AI_STORE_NOT_INITIALIZED,
      errorCode: 'AI_STORE_NOT_INITIALIZED',
    };
  }

  if (!taskId) {
    return { valid: false, error: messages.TASK_ID_MISSING, errorCode: 'TASK_ID_MISSING' };
  }

  const task = aiProcessingStore.activeTasks.find((t) => t.id === taskId);
  if (!task) {
    return { valid: false, error: messages.TASK_NOT_FOUND(taskId), errorCode: 'TASK_NOT_FOUND' };
  }

  const currentStatus = task.workflowStatus;
  if (currentStatus !== 'working' && currentStatus !== 'review') {
    return {
      valid: false,
      error: messages.TASK_STATUS_INVALID(currentStatus),
      errorCode: 'TASK_STATUS_INVALID',
      currentStatus,
    };
  }

  return { valid: true, currentStatus };
}

// ============ Translation Batch Functions ============

/**
 * 计算允许的批次大小上限
 *
 * 规则：
 * - 默认上限：MAX_BATCH_SIZE，允许 10% 容差（MAX_BATCH_SIZE_WITH_TOLERANCE）
 * - 特例：当 chunk 剩余未提交段落数 <= 2x MAX_BATCH_SIZE 时，上限提升至 2x MAX_BATCH_SIZE
 *
 * @returns hardMax - 绝对上限，超过则拒绝
 * @returns allowDoubleBatchSize - 是否处于"双倍批次大小"模式
 * @returns remainingCount - 当前 chunk 剩余未提交段落数
 */
export function calculateAllowedBatchSize(
  chunkTotal?: number,
  submittedCount?: number,
): {
  hardMax: number;
  allowDoubleBatchSize: boolean;
  remainingCount: number;
} {
  const submitted = submittedCount ?? 0;
  const remainingCount =
    typeof chunkTotal === 'number' && chunkTotal > 0 ? chunkTotal - submitted : 0;

  const allowDoubleBatchSize = remainingCount > 0 && remainingCount <= MAX_BATCH_SIZE_DOUBLE;

  const hardMax = allowDoubleBatchSize ? MAX_BATCH_SIZE_DOUBLE : MAX_BATCH_SIZE_WITH_TOLERANCE;

  return { hardMax, allowDoubleBatchSize, remainingCount };
}

/**
 * 批次大小：空批次与超过上限的批次拒绝；落在容差或「剩余段落翻倍」范围内时给出警告
 */
function validateBatchSize(
  paragraphs: unknown,
  chunkParagraphIds: string[] | undefined,
  submittedParagraphIds: Set<string> | undefined,
  messages: BatchMessages,
):
  | { valid: true; items: unknown[]; warning?: string }
  | { valid: false; error: string; errorCode: BatchErrorCode } {
  if (!Array.isArray(paragraphs) || paragraphs.length === 0) {
    return {
      valid: false,
      error: messages.EMPTY_PARAGRAPH_LIST,
      errorCode: 'EMPTY_PARAGRAPH_LIST',
    };
  }
  const items: unknown[] = paragraphs;
  if (items.length <= MAX_BATCH_SIZE) return { valid: true, items };

  const { hardMax, allowDoubleBatchSize, remainingCount } = calculateAllowedBatchSize(
    chunkParagraphIds?.length,
    submittedParagraphIds?.size,
  );
  if (items.length > hardMax) {
    return {
      valid: false,
      error: messages.BATCH_SIZE_EXCEEDED(items.length, hardMax),
      errorCode: 'BATCH_SIZE_EXCEEDED',
    };
  }
  const warning = allowDoubleBatchSize
    ? messages.BATCH_SIZE_DOUBLE_WARNING(
        items.length,
        MAX_BATCH_SIZE,
        MAX_BATCH_SIZE_DOUBLE,
        remainingCount,
      )
    : messages.BATCH_SIZE_TOLERANCE_WARNING(
        items.length,
        MAX_BATCH_SIZE,
        MAX_BATCH_SIZE_WITH_TOLERANCE,
      );
  return { valid: true, items, warning };
}

// ---- 取出校验要对照的段落 ----

/** 确保章节的 content 字段已加载（按需从 ChapterContentService 懒加载并回填） */
async function ensureChapterContentLoaded(chapter: Chapter): Promise<void> {
  if (chapter.content === undefined) {
    const content = await ChapterContentService.loadChapterContent(chapter.id);
    chapter.content = content || [];
    chapter.contentLoaded = true;
  }
}

/** 条目里写的段落 ID（只用来决定惰性扫描找哪些段落；认定与纠正由基底完成） */
function writtenParagraphIds(items: readonly unknown[]): Set<string> {
  const ids = new Set<string>();
  for (const item of items) {
    const id = (item as { paragraph_id?: unknown } | null)?.paragraph_id;
    if (typeof id === 'string' && id.trim()) ids.add(id.trim());
  }
  return ids;
}

/**
 * 在未提供 chapterId 的情况下遍历全书，惰性加载章节直到收集齐目标段落
 */
async function collectParagraphsLazy(
  book: Novel,
  wantedIds: ReadonlySet<string>,
  logInfo: { bookId: string; taskType: string; batchSize: number },
): Promise<Paragraph[]> {
  const volumes = book.volumes ?? [];
  const totalChapterCount = volumes.reduce(
    (count, volume) => count + (volume.chapters?.length || 0),
    0,
  );
  console.warn(
    '[translation-tools] ⚠️ 未提供 chapterId，触发惰性章节扫描。建议确保任务对象包含 chapterId 以提升性能',
    { ...logInfo, totalChapterCount },
  );

  const foundIds = new Set<string>();
  const paragraphs: Paragraph[] = [];

  for (const volume of volumes) {
    if (foundIds.size === wantedIds.size) break;
    for (const chapter of volume.chapters || []) {
      if (!chapter || foundIds.size === wantedIds.size) continue;
      await ensureChapterContentLoaded(chapter);
      for (const p of chapter.content ?? []) {
        if (wantedIds.has(p.id)) {
          paragraphs.push(p);
          foundIds.add(p.id);
        }
      }
    }
  }
  return paragraphs;
}

interface BatchLevelError {
  error: string;
  errorCode: string;
}

interface SubmissionParagraphs {
  book?: Novel;
  paragraphs: Paragraph[];
  /** 书或章节取不到：先报批次自身的问题（写法、重复、越界），再报这个 */
  error?: BatchLevelError;
}

/**
 * 取出这一批要对照的段落：任务带 chapterId 时是该章的全部段落（避免加载所有章节），
 * 否则遍历全书找当前分块（没有分块信息时找条目里写的 ID）。
 */
async function loadSubmissionParagraphs(
  params: {
    bookId: string;
    chapterId: string | undefined;
    taskType: string;
    items: readonly unknown[];
    allowedIds: ReadonlySet<string> | undefined;
  },
  messages: BatchMessages,
): Promise<SubmissionParagraphs> {
  const { bookId, chapterId, taskType, items, allowedIds } = params;
  const book = (await BookService.getBookById(bookId)) ?? undefined;
  if (!book) {
    return {
      paragraphs: [],
      error: { error: messages.BOOK_NOT_FOUND(bookId), errorCode: 'BOOK_NOT_FOUND' },
    };
  }
  if (!book.volumes) {
    return {
      book,
      paragraphs: [],
      error: { error: messages.BOOK_NO_VOLUMES, errorCode: 'BOOK_NO_VOLUMES' },
    };
  }
  if (!chapterId) {
    const paragraphs = await collectParagraphsLazy(book, allowedIds ?? writtenParagraphIds(items), {
      bookId,
      taskType,
      batchSize: items.length,
    });
    return { book, paragraphs };
  }
  const found = ChapterService.findChapterById(book, chapterId);
  if (!found) {
    return {
      book,
      paragraphs: [],
      error: { error: messages.CHAPTER_NOT_FOUND(chapterId), errorCode: 'CHAPTER_NOT_FOUND' },
    };
  }
  await ensureChapterContentLoaded(found.chapter);
  return { book, paragraphs: found.chapter.content ?? [] };
}

// ---- 把基底的校验结果（代码 + 数据）写成这个工具的提示语 ----

/** 自动纠正的段落 ID，以及有相近候选但缺前缀佐证而没纠正的，按条目先后 */
function describeIdCorrections(
  validation: SubmissionValidationResult,
  messages: BatchMessages,
): string[] {
  const notices = validation.corrections.map((correction) => ({
    index: correction.index,
    text: messages.PARAGRAPH_ID_AUTO_CORRECTED(correction.from, correction.to, correction.distance),
  }));
  for (const failure of validation.failed) {
    if (
      (failure.code === 'PARAGRAPH_OUT_OF_RANGE' || failure.code === 'PARAGRAPH_NOT_FOUND') &&
      failure.id &&
      failure.candidate?.reason === 'PREFIX_MISSING'
    ) {
      notices.push({
        index: failure.index,
        text: messages.CORRECTION_PREFIX_MISSING(
          failure.id,
          failure.candidate.id,
          failure.candidate.distance,
        ),
      });
    }
  }
  return notices.sort((a, b) => a.index - b.index).map((notice) => notice.text);
}

/** 条目写法有误（不是对象、缺 paragraph_id、缺译文）时整批拒绝，报出第一条 */
function buildItemShapeFailure(
  failed: readonly SubmissionFailure[],
  items: readonly unknown[],
  messages: BatchMessages,
): string | null {
  for (const failure of failed) {
    const { index } = failure;
    let error: string;
    let invalidItem: InvalidBatchItem;
    if (failure.code === 'EMPTY_PARAGRAPH_ITEM') {
      error = messages.EMPTY_PARAGRAPH_ITEM(index);
      invalidItem = { index, reason: 'EMPTY_PARAGRAPH_ITEM' };
    } else if (failure.code === 'MISSING_TRANSLATION') {
      error = messages.MISSING_TRANSLATION(index);
      invalidItem = { index, reason: 'MISSING_TRANSLATION', paragraph_id: failure.id ?? '' };
    } else if (failure.code === 'MISSING_PARAGRAPH_ID') {
      const [reason, detail] =
        failure.reason === 'legacy_index'
          ? (['LEGACY_INDEX_REJECTED', messages.LEGACY_INDEX_REJECTED] as const)
          : failure.reason === 'blank'
            ? (['INVALID_PARAGRAPH_ID', messages.INVALID_PARAGRAPH_ID] as const)
            : (['MISSING_PARAGRAPH_ID', messages.MISSING_PARAGRAPH_ID] as const);
      const writtenId = (items[index] as { paragraph_id?: unknown }).paragraph_id;
      error = messages.INVALID_PARAGRAPH(index, detail);
      invalidItem = {
        index,
        reason,
        ...(typeof writtenId === 'string' ? { paragraph_id: writtenId } : {}),
      };
    } else {
      continue;
    }
    return buildErrorResponse(error, {
      errorCode: invalidItem.reason,
      invalidItems: [invalidItem],
      note: messages.ID_NOTE,
    });
  }
  return null;
}

/** 失败项里属于给定代码的段落 ID（去重，按出现先后） */
function failedIds(
  failed: readonly SubmissionFailure[],
  codes: ReadonlyArray<SubmissionFailure['code']>,
): string[] {
  const ids = failed
    .filter((failure) => codes.includes(failure.code))
    .map((failure) => failure.id ?? '');
  return [...new Set(ids)];
}

/** 无法唯一匹配的段落 ID 及其候选，写成提示 note（最多列 3 条） */
function buildAmbiguousNote(
  failed: readonly SubmissionFailure[],
  messages: BatchMessages,
): string | undefined {
  const notes = failed.flatMap((failure) =>
    failure.code === 'AMBIGUOUS_PARAGRAPH_ID'
      ? [
          messages.PARAGRAPH_ID_AMBIGUOUS_CANDIDATES(
            failure.id ?? '',
            failure.distance,
            failure.candidateIds,
          ),
        ]
      : [],
  );
  if (notes.length === 0) return undefined;
  return `${notes.slice(0, 3).join(messages.NOTE_SEPARATOR)}${notes.length > 3 ? messages.NOTE_SUFFIX : ''}`;
}

/**
 * 这个工具对批次自身的问题整批拒绝（外部 Agent 的 submit_translations 则逐条报失败）：
 * 写法有误 → 批内重复 → 超出当前分块 → 书或章节取不到 → 空段落 → 找不到段落。
 * 没有这类问题时返回 null，其余失败（前缀、引号）逐条报。
 */
function buildBatchLevelFailure(
  validation: SubmissionValidationResult,
  params: {
    items: readonly unknown[];
    hasRange: boolean;
    loadError: BatchLevelError | undefined;
    correctionWarnings: string[];
    warning: string | undefined;
  },
  messages: BatchMessages,
): string | null {
  const { failed } = validation;
  const { correctionWarnings, warning } = params;
  const warnings = correctionWarnings.length > 0 ? correctionWarnings : undefined;

  const shapeFailure = buildItemShapeFailure(failed, params.items, messages);
  if (shapeFailure) return shapeFailure;

  const duplicates = failedIds(failed, ['DUPLICATE_PARAGRAPHS']);
  if (duplicates.length > 0) {
    return buildErrorResponse(messages.DUPLICATE_PARAGRAPHS(duplicates), {
      errorCode: 'DUPLICATE_PARAGRAPHS',
      invalidParagraphIds: duplicates,
      warning,
      warnings,
    });
  }

  if (params.hasRange) {
    const outOfRange = failedIds(failed, ['PARAGRAPH_OUT_OF_RANGE', 'AMBIGUOUS_PARAGRAPH_ID']);
    if (outOfRange.length > 0) {
      return buildErrorResponse(messages.OUT_OF_RANGE_PARAGRAPHS(outOfRange, outOfRange.length), {
        errorCode: 'OUT_OF_RANGE_PARAGRAPHS',
        invalidParagraphIds: outOfRange,
        warning,
        warnings,
        note: buildAmbiguousNote(failed, messages),
      });
    }
  }

  if (params.loadError) {
    return buildErrorResponse(params.loadError.error, {
      errorCode: params.loadError.errorCode,
      warning,
      warnings,
    });
  }

  const blank = failedIds(failed, ['EMPTY_PARAGRAPH']);
  if (blank.length > 0) {
    return buildErrorResponse(messages.EMPTY_PARAGRAPH_CANNOT_TRANSLATE(blank), {
      errorCode: 'EMPTY_PARAGRAPH_CANNOT_TRANSLATE',
      warning,
      warnings,
    });
  }

  const missing = failedIds(failed, ['PARAGRAPH_NOT_FOUND', 'AMBIGUOUS_PARAGRAPH_ID']);
  if (missing.length > 0) {
    return buildErrorResponse(messages.PARAGRAPH_NOT_FOUND(missing), {
      errorCode: 'PARAGRAPH_NOT_FOUND',
      warning,
      warnings,
      note: buildAmbiguousNote(failed, messages),
    });
  }

  return null;
}

/** 逐条报的失败：原文前缀没通过、译文丢了原文的引号 */
function describeItemFailure(
  failure: SubmissionFailure,
  messages: BatchMessages,
): FailedParagraphItem {
  const paragraphId = failure.id ?? '';
  const item = (errorCode: BatchErrorCode, error: string): FailedParagraphItem => ({
    paragraph_id: paragraphId,
    error_code: errorCode,
    error,
  });
  switch (failure.code) {
    case 'MISSING_ORIGINAL_TEXT_PREFIX':
      return item(failure.code, messages.MISSING_ORIGINAL_TEXT_PREFIX(paragraphId));
    case 'ORIGINAL_TEXT_PREFIX_TOO_SHORT':
      return item(
        failure.code,
        messages.ORIGINAL_TEXT_PREFIX_TOO_SHORT(paragraphId, failure.limit),
      );
    case 'ORIGINAL_TEXT_PREFIX_MISMATCH':
      return item(
        failure.code,
        messages.ORIGINAL_TEXT_PREFIX_MISMATCH(paragraphId, failure.prefix),
      );
    case 'MISSING_QUOTE_SYMBOLS':
      return item(
        'PARAM_VALIDATION_FAILED',
        messages.MISSING_QUOTE_SYMBOLS(
          paragraphId,
          failure.missing.map((quote) => {
            if (quote.kind === 'ascii_pair') return messages.ASCII_QUOTE_PAIR;
            const accepted = quote.accepted.join(' ');
            return quote.kind === 'open'
              ? messages.QUOTE_OPEN(quote.symbol, accepted)
              : messages.QUOTE_CLOSE(quote.symbol, accepted);
          }),
        ),
      );
    default:
      // 批次自身的问题已在 buildBatchLevelFailure 整批拒绝，走不到这里
      return item('PARAM_VALIDATION_FAILED', messages.PARAM_VALIDATION_FAILED);
  }
}

function describeItemWarning(warning: SubmissionWarning, messages: BatchMessages): string {
  switch (warning.code) {
    case 'ORIGINAL_TEXT_PREFIX_TOO_LONG':
      return messages.ORIGINAL_TEXT_PREFIX_TOO_LONG(warning.id, warning.limit);
    case 'SOURCE_KEPT':
      return agentText('aiValidation.sourceKept', { id: warning.id });
    case 'TRANSLATION_LENGTH_SHORT':
      return messages.TRANSLATION_LENGTH_SHORT(warning.id, warning.percentage);
    case 'TRANSLATION_LENGTH_LONG':
      return messages.TRANSLATION_LENGTH_LONG(warning.id, warning.percentage);
  }
}

interface AcceptedParagraph {
  paragraph_id: string;
  translated_text: string;
}

type BatchEvaluation =
  | { kind: 'failure'; response: string }
  | {
      kind: 'ok';
      /** 通过校验的段落（与已有译文重复的也算已处理，用来推进进度） */
      acceptedParagraphs: AcceptedParagraph[];
      failedParagraphs: FailedParagraphItem[];
      warnings: string[];
    };

/**
 * 校验一批译文：取出要对照的段落，交给基底校验，再把结果写成这个工具的失败项与警告。
 *
 * 工具层只负责校验，不修改段落数据：实际的写入由调用方的 onParagraphsExtracted 回调统一完成
 * （无论任务类型都新建译文版本以保留历史），避免双重写入，也不会在部分段落没通过时留下半截数据。
 */
async function evaluateBatch(
  params: {
    bookId: string;
    chapterId: string | undefined;
    taskType: string;
    items: readonly unknown[];
    allowedIds: ReadonlySet<string> | undefined;
    enableOriginalTextValidation: boolean;
    targetLanguage: AppLocale;
    warning: string | undefined;
  },
  messages: BatchMessages,
): Promise<BatchEvaluation> {
  const { items, allowedIds, targetLanguage, warning } = params;
  const loaded = await loadSubmissionParagraphs(params, messages);

  // 站内翻译打开基底的全部规则：分块范围、前缀佐证才纠正 ID、还原「」、丢引号拒收、
  // 长度与原样保留的提醒、与已有译文重复的不再新建版本
  const validation = validateTranslationSubmission(loaded.paragraphs, items, {
    targetLanguage,
    allowedIds,
    idCorrection: 'prefix-confirmed',
    prefixValidation: params.enableOriginalTextValidation,
    rejectEmptyParagraphs: true,
    restoreSourceQuotes: true,
    rejectMissingQuotes: true,
    lengthWarnings: true,
    sourceKeptWarnings: true,
    detectDuplicates: true,
  });
  const correctionWarnings = describeIdCorrections(validation, messages);

  const batchFailure = buildBatchLevelFailure(
    validation,
    {
      items,
      hasRange: allowedIds !== undefined,
      loadError: loaded.error,
      correctionWarnings,
      warning,
    },
    messages,
  );
  if (batchFailure) return { kind: 'failure', response: batchFailure };

  const failedParagraphs = validation.failed.map((failure) =>
    describeItemFailure(failure, messages),
  );
  const warnings = validation.warnings.map((item) => describeItemWarning(item, messages));
  const duplicateCount = validation.accepted.filter((item) => item.duplicate).length;
  if (duplicateCount > 0) {
    warnings.push(messages.TRANSLATION_DUPLICATE(duplicateCount));
  }
  // 通过校验的段落再做机械校验（符号、凭空多出的破折号或引号、残留假名、译名没用上），
  // 与外部 Agent 的 submit_translations 共用同一个入口；只提醒，不拦截。
  // 站内会把「」还原、丢了引号的段落直接拒收，所以不再比较引号写法
  if (loaded.book) {
    warnings.push(
      ...(await reviewChapterSubmission({
        book: loaded.book,
        chapter: undefined,
        chapterParagraphs: [],
        batch: validation.accepted.map((item) => ({
          id: item.paragraph.id,
          original: item.paragraph.text,
          translation: item.text,
        })),
        language: targetLanguage,
        quotesEnforced: true,
      })),
    );
  }
  warnings.push(...correctionWarnings);

  if (validation.accepted.length === 0) {
    return {
      kind: 'failure',
      response: buildErrorResponse(messages.ALL_PARAGRAPHS_FAILED, {
        errorCode: 'ALL_PARAGRAPHS_FAILED',
        errors: failedParagraphs.map((item) => item.error),
        warnings: warnings.length > 0 ? warnings : undefined,
        failedParagraphs,
        warning,
      }),
    };
  }

  return {
    kind: 'ok',
    acceptedParagraphs: validation.accepted.map((item) => ({
      paragraph_id: item.paragraph.id,
      translated_text: item.text,
    })),
    failedParagraphs,
    warnings,
  };
}

// ============ Tool Definitions ============

/**
 * add_translation_batch 的前置条件校验，返回错误字符串或 null
 */
function validateAddBatchPreconditions(
  params: {
    bookId: string | undefined;
    taskType: string | undefined;
    aiModelId: string | undefined;
    chapterId: string | undefined;
    taskId: string | undefined;
  },
  messages: BatchMessages,
): { error: string; errorCode: string } | null {
  const { bookId, taskType, aiModelId, chapterId, taskId } = params;
  if (!bookId) return { error: messages.BOOK_ID_MISSING, errorCode: 'BOOK_ID_MISSING' };
  if (!taskType)
    return {
      error: messages.TASK_TYPE_MISSING(taskId || 'unknown'),
      errorCode: 'TASK_TYPE_MISSING',
    };
  if (!['translation', 'polish', 'proofreading'].includes(taskType)) {
    return { error: messages.TASK_TYPE_UNSUPPORTED(taskType), errorCode: 'TASK_TYPE_UNSUPPORTED' };
  }
  if (!aiModelId) return { error: messages.AI_MODEL_ID_MISSING, errorCode: 'AI_MODEL_ID_MISSING' };
  if (!chapterId) {
    console.warn('[translation-tools] 任务缺少 chapterId，将触发惰性章节扫描', {
      taskId,
      taskType,
      bookId,
    });
  }
  return null;
}

/**
 * 收集当前任务的未完成待办提醒（供 working 状态下批量提交后返回）
 */
function collectIncompleteTodos(
  taskId: string | undefined,
): { incomplete_count: number; todos: Array<{ id: string; text: string }> } | undefined {
  if (!taskId) return undefined;
  const incompleteTodos = TodoListService.getTodosByTaskId(taskId).filter(
    (t) => t.status !== 'done',
  );
  if (incompleteTodos.length === 0) return undefined;
  return {
    incomplete_count: incompleteTodos.length,
    todos: incompleteTodos.map((t) => ({ id: t.id, text: t.text })),
  };
}

/** 将已接受段落 ID 合入 submittedParagraphIds 集合（防止下次批次重复提交） */
function trackSubmittedParagraphIds(
  submittedParagraphIds: Set<string> | undefined,
  acceptedParagraphs: AcceptedParagraph[],
): void {
  if (!submittedParagraphIds) return;
  for (const item of acceptedParagraphs) {
    submittedParagraphIds.add(item.paragraph_id);
  }
}

/** 通过 onAction 回调向调用方报告本次批量操作（若回调存在） */
function emitBatchActionReport(
  onAction: ToolContext['onAction'],
  processedCount: number,
  firstParagraphId: string,
  acceptedParagraphs: AcceptedParagraph[],
  actionLocale: AppLocale,
): void {
  if (!onAction) return;
  const preview = acceptedParagraphs
    .map((item) => item.paragraph_id)
    .slice(0, 3)
    .join(', ');
  const suffix = acceptedParagraphs.length > 3 ? '...' : '';
  onAction({
    type: 'update',
    entity: 'translation',
    data: {
      paragraph_id: firstParagraphId,
      translation_id: `batch_${processedCount}_${Date.now()}`,
      old_translation: '',
      // 操作概要展示在界面上，使用执行的界面语言
      new_translation: translateText(actionLocale, 'aiRun.batchAction', {
        count: processedCount,
        preview,
        suffix,
      }),
    },
  });
}

interface BuildSuccessResponseParams {
  processedCount: number;
  acceptedParagraphs: AcceptedParagraph[];
  failedParagraphs: FailedParagraphItem[];
  taskType: string;
  combinedWarnings: string[];
  warning: string | undefined;
  taskId: string | undefined;
}

/** 组装 add_translation_batch 工具成功时返回的 JSON 结构 */
function buildSuccessResponse(params: BuildSuccessResponseParams, messages: BatchMessages): string {
  const {
    processedCount,
    acceptedParagraphs,
    failedParagraphs,
    taskType,
    combinedWarnings,
    warning,
    taskId,
  } = params;
  const todoReminder = collectIncompleteTodos(taskId);
  const responseResult: Record<string, unknown> = {
    success: true,
    message:
      failedParagraphs.length > 0
        ? messages.PARTIAL_SUCCESS_SUMMARY(processedCount, failedParagraphs.length)
        : messages.PROCESSED(processedCount),
    processed_count: processedCount,
    accepted_paragraphs: acceptedParagraphs,
    ...(failedParagraphs.length > 0
      ? {
          failed_paragraphs: failedParagraphs,
          result_code: 'PARTIAL_SUCCESS' as BatchResultCode,
        }
      : {}),
    task_type: taskType,
    ...(combinedWarnings.length > 0 ? { quality_warnings: combinedWarnings } : {}),
    ...(warning ? { warning } : {}),
    ...(todoReminder ? { todo_reminder: todoReminder } : {}),
  };

  return JSON.stringify(responseResult);
}

/**
 * add_translation_batch 工具的主处理入口。
 *
 * 这里只做这个工具自己的事：任务状态与批次大小、取出要对照的段落、把结果写成响应；
 * 一条译文指向哪个段落、能不能收，由基底的 validateTranslationSubmission 决定。
 */
async function handleAddTranslationBatch(
  args: Record<string, unknown>,
  context: ToolContext,
): Promise<string> {
  const targetLanguage = context.languages?.targetLanguage ?? 'zh-CN';
  const messages = createBatchMessages();
  const { bookId, onAction, taskId, aiProcessingStore, submittedParagraphIds, chunkBoundaries } =
    context;

  // 验证任务状态 - 只能在 working 状态下调用
  const statusValidation = validateTaskStatus(aiProcessingStore, taskId, messages);
  if (!statusValidation.valid) {
    return buildErrorResponse(statusValidation.error || messages.TASK_ID_MISSING, {
      errorCode: statusValidation.errorCode ?? 'TASK_ID_MISSING',
    });
  }

  // 复用验证过的任务对象
  const task = aiProcessingStore!.activeTasks.find((t) => t.id === taskId)!;
  const taskType = task.type;
  const chapterId = task.chapterId;

  const precondError = validateAddBatchPreconditions(
    {
      bookId,
      taskType,
      aiModelId: context.aiModelId,
      chapterId,
      taskId,
    },
    messages,
  );
  if (precondError)
    return buildErrorResponse(precondError.error, { errorCode: precondError.errorCode });

  const sizeCheck = validateBatchSize(
    args.paragraphs,
    chunkBoundaries?.paragraphIds,
    submittedParagraphIds,
    messages,
  );
  if (!sizeCheck.valid) {
    return buildErrorResponse(sizeCheck.error, {
      errorCode: sizeCheck.errorCode,
      note: messages.ID_NOTE,
    });
  }
  const { warning } = sizeCheck;

  let evaluation: BatchEvaluation;
  try {
    evaluation = await evaluateBatch(
      {
        bookId: bookId!,
        chapterId,
        taskType,
        items: sizeCheck.items,
        // 没有分块信息（或分块为空）时不限定范围
        allowedIds: chunkBoundaries?.allowedParagraphIds?.size
          ? chunkBoundaries.allowedParagraphIds
          : undefined,
        enableOriginalTextValidation: context.enableOriginalTextValidation === true,
        targetLanguage,
        warning,
      },
      messages,
    );
  } catch (error) {
    const errorMsg = agentErrorMessage(error, 'aiBatchFeedback.UNKNOWN_ERROR');
    return buildErrorResponse(messages.BATCH_PROCESS_ERROR(errorMsg), {
      errorCode: localizedErrorCode(error, 'BATCH_PROCESS_ERROR'),
      warning,
    });
  }
  if (evaluation.kind === 'failure') return evaluation.response;
  const { acceptedParagraphs, failedParagraphs } = evaluation;

  trackSubmittedParagraphIds(submittedParagraphIds, acceptedParagraphs);
  emitBatchActionReport(
    onAction,
    acceptedParagraphs.length,
    acceptedParagraphs[0]?.paragraph_id || '',
    acceptedParagraphs,
    context.languages?.uiLocale ?? 'zh-CN',
  );

  return buildSuccessResponse(
    {
      processedCount: acceptedParagraphs.length,
      acceptedParagraphs,
      failedParagraphs,
      taskType,
      combinedWarnings: evaluation.warnings,
      warning,
      taskId,
    },
    messages,
  );
}

export interface CreateTranslationToolsOptions {
  enableOriginalTextValidation?: boolean;
}

export function createTranslationTools(options?: CreateTranslationToolsOptions): ToolDefinition[] {
  const validate = options?.enableOriginalTextValidation === true;
  const itemRequired = validate
    ? ['paragraph_id', 'original_text_prefix', 'translated_text']
    : ['paragraph_id', 'translated_text'];

  return [
    {
      definition: toolDefinition('add_translation_batch', {
        type: 'object',
        properties: {
          paragraphs: {
            type: 'array',
            description: describeTool('add_translation_batch.parameters.properties.paragraphs'),
            items: {
              type: 'object',
              properties: {
                paragraph_id: {
                  type: 'string',
                  description: describeTool(
                    'add_translation_batch.parameters.properties.paragraphs.items.properties.paragraph_id',
                  ),
                },
                original_text_prefix: {
                  type: 'string',
                  description: describeTool(
                    'add_translation_batch.parameters.properties.paragraphs.items.properties.original_text_prefix' +
                      (validate ? '.enabled' : '.disabled'),
                  ),
                },
                translated_text: {
                  type: 'string',
                  description: describeTool(
                    'add_translation_batch.parameters.properties.paragraphs.items.properties.translated_text',
                  ),
                },
              },
              required: itemRequired,
            },
          },
        },
        required: ['paragraphs'],
      }),
      handler: async (args, context: ToolContext) => handleAddTranslationBatch(args, context),
    },
  ];
}
