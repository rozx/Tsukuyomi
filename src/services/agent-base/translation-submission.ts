import type { AppLocale } from 'src/models/locale';
import type { Paragraph } from 'src/models/novel';
import { isEmptyParagraph, isSymbolOnly } from 'src/utils/text-utils';
import { restoreSourceQuotes } from 'src/utils/translation-normalizer';
import {
  checkOriginalTextPrefix,
  findBestParagraphIdMatch,
  prefixMatchesOriginal,
} from './translation-batch-validation';

/**
 * 基底 · 提交译文的校验：一批译文各自指向哪个段落、原文前缀对不对、译文能不能收。
 * 站内的 add_translation_batch 与外部 Agent（MCP）的 submit_translations 都走这里；
 * 结果是代码加数据，不含文字：两边各自写成自己的提示语和响应格式。
 * 只有一边在用的规则是选项（默认都不开），由各自的适配层决定开不开。
 * 批次大小、任务状态、写入方式与持久化不在这里。
 */

/**
 * 段落 ID 有轻微拼写偏差（编辑距离 2 以内，见 findBestParagraphIdMatch）时怎么纠正：
 * - `prefix-confirmed`：候选唯一，且条目的原文前缀出自候选段落的原文
 * - `unique-candidate`：候选唯一即纠正
 */
export type ParagraphIdCorrectionMode = 'prefix-confirmed' | 'unique-candidate';

export interface SubmissionValidationOptions {
  targetLanguage: AppLocale;
  idCorrection: ParagraphIdCorrectionMode;
  /** 可提交的段落范围（站内：当前分块）；不给时为 paragraphs 里的全部段落 */
  allowedIds?: ReadonlySet<string> | undefined;
  /** 校验 original_text_prefix：没给、太短、对不上原文时拒收，过长只提醒 */
  prefixValidation?: boolean;
  /** 空段落不接受译文 */
  rejectEmptyParagraphs?: boolean;
  /** 简繁目标：把被改写成“”‘’的「」『』按原文还原后再校验，通过的译文是还原后的 */
  restoreSourceQuotes?: boolean;
  /** 译文丢了原文的引号时拒收 */
  rejectMissingQuotes?: boolean;
  /** 译文相对原文过短或过长时提醒 */
  lengthWarnings?: boolean;
  /** 译文与原文相同时提醒（纯符号段落除外） */
  sourceKeptWarnings?: boolean;
  /** 译文与该语言已有的某个版本完全相同时标为 duplicate */
  detectDuplicates?: boolean;
}

export interface AcceptedSubmission {
  /** 在提交批次里的位置 */
  index: number;
  paragraph: Paragraph;
  /** 要写入的译文 */
  text: string;
  /** 与该语言已有的某个译文版本完全相同（只在 detectDuplicates 时判定） */
  duplicate: boolean;
}

/** 有拼写相近的唯一候选、但没纠正的原因 */
export interface UnconfirmedIdCandidate {
  id: string;
  distance: number;
  reason: 'PREFIX_MISSING' | 'PREFIX_MISMATCH';
}

export type MissingQuote =
  /** 英文目标：直引号不成对 */
  { kind: 'ascii_pair' } | { kind: 'open' | 'close'; symbol: string; accepted: string[] };

type SubmissionFailureDetail =
  | { code: 'EMPTY_PARAGRAPH_ITEM' | 'MISSING_TRANSLATION' | 'DUPLICATE_PARAGRAPHS' }
  | { code: 'MISSING_PARAGRAPH_ID'; reason: 'absent' | 'blank' | 'legacy_index' }
  | {
      /** OUT_OF_RANGE：不在 allowedIds 里；NOT_FOUND：给出的段落里没有 */
      code: 'PARAGRAPH_OUT_OF_RANGE' | 'PARAGRAPH_NOT_FOUND';
      candidate?: UnconfirmedIdCandidate;
    }
  | { code: 'AMBIGUOUS_PARAGRAPH_ID'; distance: number; candidateIds: string[] }
  | { code: 'EMPTY_PARAGRAPH' }
  | { code: 'MISSING_ORIGINAL_TEXT_PREFIX' | 'ORIGINAL_TEXT_PREFIX_MISMATCH'; prefix: string }
  | { code: 'ORIGINAL_TEXT_PREFIX_TOO_SHORT'; prefix: string; limit: number }
  | { code: 'MISSING_QUOTE_SYMBOLS'; missing: MissingQuote[] };

/** id：认定（或纠正）后的段落 ID；认不出时是条目里写的 ID；没写时为 null */
export type SubmissionFailure = { index: number; id: string | null } & SubmissionFailureDetail;

export type SubmissionWarning = { index: number; id: string } & (
  | { code: 'ORIGINAL_TEXT_PREFIX_TOO_LONG'; limit: number }
  | { code: 'SOURCE_KEPT' }
  | { code: 'TRANSLATION_LENGTH_SHORT' | 'TRANSLATION_LENGTH_LONG'; percentage: number }
);

export interface ParagraphIdCorrection {
  index: number;
  from: string;
  to: string;
  distance: number;
}

export interface SubmissionValidationResult {
  accepted: AcceptedSubmission[];
  failed: SubmissionFailure[];
  warnings: SubmissionWarning[];
  corrections: ParagraphIdCorrection[];
}

interface ParsedItem {
  id: string;
  prefix: string;
  text: string;
}

type ItemParse =
  | { ok: true; item: ParsedItem }
  | { ok: false; id: string | null; detail: SubmissionFailureDetail };

/** 条目的写法：是不是对象、有没有段落 ID 和译文（两边工具的字段名相同） */
function parseSubmissionItem(raw: unknown): ItemParse {
  if (!raw || typeof raw !== 'object') {
    return { ok: false, id: null, detail: { code: 'EMPTY_PARAGRAPH_ITEM' } };
  }
  const record = raw as Record<string, unknown>;
  const rawId = record.paragraph_id;
  if (typeof rawId !== 'string' || !rawId) {
    // 旧的 index 写法已废弃，单独标出来
    const reason = typeof record.index === 'number' ? 'legacy_index' : 'absent';
    return { ok: false, id: null, detail: { code: 'MISSING_PARAGRAPH_ID', reason } };
  }
  const id = rawId.trim();
  if (!id) {
    return { ok: false, id: null, detail: { code: 'MISSING_PARAGRAPH_ID', reason: 'blank' } };
  }
  const text = typeof record.translated_text === 'string' ? record.translated_text : '';
  if (!text.trim()) {
    return { ok: false, id, detail: { code: 'MISSING_TRANSLATION' } };
  }
  const prefix =
    typeof record.original_text_prefix === 'string' ? record.original_text_prefix.trim() : '';
  return { ok: true, item: { id, prefix, text } };
}

type IdResolution =
  /** distance 有值表示 id 是纠正后的 */
  { ok: true; id: string; distance?: number } | { ok: false; detail: SubmissionFailureDetail };

/** 条目指向哪个段落：ID 原样命中，或在可提交范围内找拼写相近的唯一候选 */
function resolveParagraphId(
  item: ParsedItem,
  paragraphById: ReadonlyMap<string, Paragraph>,
  options: SubmissionValidationOptions,
): IdResolution {
  const { allowedIds } = options;
  const inScope = allowedIds ? allowedIds.has(item.id) : paragraphById.has(item.id);
  if (inScope) {
    return paragraphById.has(item.id)
      ? { ok: true, id: item.id }
      : { ok: false, detail: { code: 'PARAGRAPH_NOT_FOUND' } };
  }

  const code = allowedIds ? 'PARAGRAPH_OUT_OF_RANGE' : 'PARAGRAPH_NOT_FOUND';
  const match = findBestParagraphIdMatch(item.id, allowedIds ?? new Set(paragraphById.keys()));
  if (match.type === 'no_match') return { ok: false, detail: { code } };
  if (match.type === 'ambiguous') {
    return {
      ok: false,
      detail: {
        code: 'AMBIGUOUS_PARAGRAPH_ID',
        distance: match.distance,
        candidateIds: match.candidateIds,
      },
    };
  }

  const { matchedId, distance } = match;
  const candidate = paragraphById.get(matchedId);
  if (options.idCorrection === 'prefix-confirmed') {
    const candidateText = candidate?.text.trim() ?? '';
    const confirmed =
      item.prefix !== '' &&
      candidateText !== '' &&
      prefixMatchesOriginal(item.prefix, candidateText);
    if (!confirmed) {
      const reason = item.prefix ? 'PREFIX_MISMATCH' : 'PREFIX_MISSING';
      return { ok: false, detail: { code, candidate: { id: matchedId, distance, reason } } };
    }
  }
  return candidate
    ? { ok: true, id: matchedId, distance }
    : { ok: false, detail: { code: 'PARAGRAPH_NOT_FOUND' } };
}

/**
 * 引号对匹配规则：
 * - 「」 原文 → 译文可用 「」 或 “”（弯双引号）或 ‘’（弯单引号）
 * - 『』 原文 → 译文可用 『』 或 “” 或 ‘’
 * 简繁保持原有规则；英文目标额外接受成对的直引号。
 */
const QUOTE_PAIR_RULES: ReadonlyArray<{
  originalOpen: string;
  originalClose: string;
  acceptedOpens: string[];
  acceptedCloses: string[];
}> = [
  {
    originalOpen: '「',
    originalClose: '」',
    acceptedOpens: ['「', '“', '‘'],
    acceptedCloses: ['」', '”', '’'],
  },
  {
    originalOpen: '『',
    originalClose: '』',
    acceptedOpens: ['『', '“', '‘'],
    acceptedCloses: ['』', '”', '’'],
  },
  {
    originalOpen: '“',
    originalClose: '”',
    acceptedOpens: ['“', '"'],
    acceptedCloses: ['”', '"'],
  },
];

type QuotePairRule = (typeof QUOTE_PAIR_RULES)[number];

const countSymbol = (text: string, symbol: string): number => text.split(symbol).length - 1;

const countSymbols = (text: string, symbols: readonly string[]): number =>
  symbols.reduce((count, symbol) => count + countSymbol(text, symbol), 0);

/** 英文路径按剩余配额取用引号，避免不同原文规则重复使用同一符号。 */
function consumeQuoteSymbols(
  remaining: Map<string, number>,
  symbols: readonly string[],
  required: number,
): number {
  let count = 0;
  for (const symbol of symbols) {
    if (symbol === '"') continue;
    const available = remaining.get(symbol) ?? 0;
    const used = Math.min(available, required - count);
    remaining.set(symbol, available - used);
    count += used;
    if (count === required) break;
  }
  return count;
}

/** 原文不平衡时只要求可确认的符号，避免抓取噪声阻止提交。 */
function getRequiredQuoteCounts(
  originalText: string,
  rule: QuotePairRule,
): { open: number; close: number } {
  const open = countSymbol(originalText, rule.originalOpen);
  const close = countSymbol(originalText, rule.originalClose);
  if (open > 0 && close > 0) {
    const pairs = Math.min(open, close);
    return { open: pairs, close: pairs };
  }
  return { open: open > 0 ? 1 : 0, close: close > 0 ? 1 : 0 };
}

/**
 * 译文遗漏了原文的哪些引号。
 * - 原文引号平衡时：按成对数量严格校验
 * - 原文引号不平衡时：降级为最小可用校验，避免因原文脏数据导致无法提交
 */
function detectMissingQuotes(
  originalText: string,
  translatedText: string,
  targetLanguage: AppLocale,
): MissingQuote[] {
  const hasOriginalQuotes = QUOTE_PAIR_RULES.some(
    (rule) => originalText.includes(rule.originalOpen) || originalText.includes(rule.originalClose),
  );
  if (!hasOriginalQuotes) return [];

  const english = targetLanguage === 'en-US';
  const missing: MissingQuote[] = [];
  const asciiQuotes = english ? countSymbol(translatedText, '"') : 0;
  if (asciiQuotes % 2) missing.push({ kind: 'ascii_pair' });
  let remainingAsciiPairs = Math.floor(asciiQuotes / 2);
  const remainingSymbols = new Map(
    QUOTE_PAIR_RULES.flatMap((rule) => [...rule.acceptedOpens, ...rule.acceptedCloses]).map(
      (symbol) => [symbol, countSymbol(translatedText, symbol)] as const,
    ),
  );

  // 先满足候选类型较少的规则，避免宽规则占用仅窄规则可用的引号。
  const rules = english
    ? [...QUOTE_PAIR_RULES].sort((a, b) => a.acceptedOpens.length - b.acceptedOpens.length)
    : QUOTE_PAIR_RULES;
  for (const rule of rules) {
    const required = getRequiredQuoteCounts(originalText, rule);
    const opens = english
      ? consumeQuoteSymbols(remainingSymbols, rule.acceptedOpens, required.open)
      : countSymbols(translatedText, rule.acceptedOpens);
    const closes = english
      ? consumeQuoteSymbols(remainingSymbols, rule.acceptedCloses, required.close)
      : countSymbols(translatedText, rule.acceptedCloses);
    // 每对直引号只能补足一类原文引号，不能在后续规则中重复计数。
    const usedAsciiPairs = Math.min(
      remainingAsciiPairs,
      Math.max(required.open - opens, required.close - closes, 0),
    );
    remainingAsciiPairs -= usedAsciiPairs;

    if (opens + usedAsciiPairs < required.open) {
      missing.push({ kind: 'open', symbol: rule.originalOpen, accepted: rule.acceptedOpens });
    }
    if (closes + usedAsciiPairs < required.close) {
      missing.push({ kind: 'close', symbol: rule.originalClose, accepted: rule.acceptedCloses });
    }
  }

  return missing;
}

/** 译文与该语言已有的某个版本（选用的或历史的）是否完全相同 */
function duplicatesExistingTranslation(
  paragraph: Paragraph,
  text: string,
  targetLanguage: AppLocale,
): boolean {
  return (paragraph.translations ?? []).some(
    (version) => (version.language ?? 'zh-CN') === targetLanguage && version.translation === text,
  );
}

function lengthWarning(
  originalText: string,
  text: string,
  targetLanguage: AppLocale,
): { code: 'TRANSLATION_LENGTH_SHORT' | 'TRANSLATION_LENGTH_LONG'; percentage: number } | null {
  if (originalText.length === 0) return null;
  const ratio = text.length / originalText.length;
  const percentage = Math.round(ratio * 100);
  if (ratio < (targetLanguage === 'en-US' ? 0.15 : 0.3)) {
    return { code: 'TRANSLATION_LENGTH_SHORT', percentage };
  }
  if (ratio > (targetLanguage === 'en-US' ? 6 : 3)) {
    return { code: 'TRANSLATION_LENGTH_LONG', percentage };
  }
  return null;
}

type TextCheck =
  | { ok: true; text: string; duplicate: boolean; warnings: SubmissionWarning[] }
  | { ok: false; detail: SubmissionFailureDetail; warnings: SubmissionWarning[] };

/** 段落认定之后的校验：原文前缀、与原文相同、与已有译文重复、长度、引号 */
function checkSubmittedText(
  index: number,
  item: ParsedItem,
  paragraph: Paragraph,
  options: SubmissionValidationOptions,
): TextCheck {
  const { targetLanguage } = options;
  const warnings: SubmissionWarning[] = [];
  const id = paragraph.id;
  const originalText = paragraph.text.trim();

  if (options.prefixValidation) {
    const outcome = checkOriginalTextPrefix(item.prefix, originalText);
    if (outcome.warning) {
      warnings.push({ index, id, code: outcome.warning.errorCode, limit: outcome.warning.limit });
    }
    if (outcome.failure) {
      const { failure } = outcome;
      const detail: SubmissionFailureDetail =
        failure.errorCode === 'ORIGINAL_TEXT_PREFIX_TOO_SHORT'
          ? { code: failure.errorCode, prefix: item.prefix, limit: failure.limit }
          : { code: failure.errorCode, prefix: item.prefix };
      return { ok: false, detail, warnings };
    }
  }

  // 简繁译文尊重原文引号：把被改写成“”‘’的「」『』还原
  const text =
    options.restoreSourceQuotes && targetLanguage !== 'en-US'
      ? restoreSourceQuotes(paragraph.text, item.text)
      : item.text;

  // 原样保留时不把原文自带的标点误判为翻译丢失，例如英文英寸符号。
  const sourceKept = text.trim() === originalText;
  if (sourceKept && options.sourceKeptWarnings && !isSymbolOnly(originalText)) {
    warnings.push({ index, id, code: 'SOURCE_KEPT' });
  }
  const duplicate =
    options.detectDuplicates === true &&
    duplicatesExistingTranslation(paragraph, text, targetLanguage);
  if (sourceKept || duplicate) return { ok: true, text, duplicate, warnings };

  if (options.lengthWarnings) {
    const warning = lengthWarning(paragraph.text, text, targetLanguage);
    if (warning) warnings.push({ index, id, ...warning });
  }
  if (options.rejectMissingQuotes) {
    const missing = detectMissingQuotes(paragraph.text, text, targetLanguage);
    if (missing.length > 0) {
      return { ok: false, detail: { code: 'MISSING_QUOTE_SYMBOLS', missing }, warnings };
    }
  }
  return { ok: true, text, duplicate: false, warnings };
}

/**
 * 校验一批提交的译文。
 *
 * @param paragraphs 可以对上的段落（一章的全部段落，或调用方已经取到的那些）
 * @param items 工具参数里的条目，原样传入：`{ paragraph_id, translated_text, original_text_prefix? }`
 */
export function validateTranslationSubmission(
  paragraphs: readonly Paragraph[],
  items: readonly unknown[],
  options: SubmissionValidationOptions,
): SubmissionValidationResult {
  const paragraphById = new Map(paragraphs.map((paragraph) => [paragraph.id, paragraph]));
  const result: SubmissionValidationResult = {
    accepted: [],
    failed: [],
    warnings: [],
    corrections: [],
  };
  const seenIds = new Set<string>();

  items.forEach((raw, index) => {
    const parsed = parseSubmissionItem(raw);
    if (!parsed.ok) {
      result.failed.push({ index, id: parsed.id, ...parsed.detail });
      return;
    }
    const { item } = parsed;

    const resolution = resolveParagraphId(item, paragraphById, options);
    const id = resolution.ok ? resolution.id : item.id;
    if (resolution.ok && resolution.distance !== undefined) {
      result.corrections.push({ index, from: item.id, to: id, distance: resolution.distance });
    }
    // 同一个 ID（纠正后的，或认不出的原样）在批次里只收第一条
    if (seenIds.has(id)) {
      result.failed.push({ index, id, code: 'DUPLICATE_PARAGRAPHS' });
      return;
    }
    seenIds.add(id);
    if (!resolution.ok) {
      result.failed.push({ index, id, ...resolution.detail });
      return;
    }

    const paragraph = paragraphById.get(id)!;
    if (options.rejectEmptyParagraphs && isEmptyParagraph(paragraph.text)) {
      result.failed.push({ index, id, code: 'EMPTY_PARAGRAPH' });
      return;
    }

    const check = checkSubmittedText(index, item, paragraph, options);
    result.warnings.push(...check.warnings);
    if (check.ok) {
      result.accepted.push({ index, paragraph, text: check.text, duplicate: check.duplicate });
    } else {
      result.failed.push({ index, id, ...check.detail });
    }
  });

  return result;
}
