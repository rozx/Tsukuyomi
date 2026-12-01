import type { AppLocale } from 'src/models/locale';
import type { Chapter, Paragraph } from 'src/models/novel';
import { ChapterContentService } from 'src/services/chapter-content-service';
import { getLanguageTranslation } from 'src/services/localization/selection';
import { fuzzyMatchIndexes } from './keyword-match';
import { matchTextsByRegexWithDeadline, RegexMatchTimeoutError } from './regex-worker-matcher';

/**
 * 跨章节扫描段落：搜索与词频统计。站内 Agent 的工具与外部 Agent（MCP）的工具共用这一份。
 *
 * 扫描是确定性的线性扫描：正文不在内存里的章节分批从存储读取，不依赖全文索引是否建好。
 */

/** 每批从存储读取的章节数：全书扫描时分批读，避免一次把整本书的正文都放进内存 */
const CHAPTER_LOAD_BATCH = 40;

export type ParagraphSearchTarget = 'original' | 'translation' | 'both';

/** 搜索词不是合法的正则表达式 */
export class InvalidSearchPatternError extends Error {
  constructor(detail: string) {
    super(`Invalid regular expression: ${detail}`);
    this.name = 'InvalidSearchPatternError';
  }
}

/** 按顺序逐章给出段落；正文不在内存里的章节分批从存储读取 */
export async function* scanChapters(
  chapters: readonly Chapter[],
): AsyncGenerator<{ chapter: Chapter; paragraphs: Paragraph[] }> {
  for (let start = 0; start < chapters.length; start += CHAPTER_LOAD_BATCH) {
    const batch = chapters.slice(start, start + CHAPTER_LOAD_BATCH);
    const missingIds = batch.filter((ch) => ch.content === undefined).map((ch) => ch.id);
    const loaded =
      missingIds.length > 0
        ? await ChapterContentService.loadChapterContentsBatch(missingIds)
        : new Map<string, Paragraph[] | undefined>();
    for (const chapter of batch) {
      yield { chapter, paragraphs: chapter.content ?? loaded.get(chapter.id) ?? [] };
    }
  }
}

/** 段落在指定语言下当前选用的译文；没有时为空字符串 */
export function selectedTranslationText(paragraph: Paragraph, language: AppLocale): string {
  return getLanguageTranslation(paragraph, language)?.translation ?? '';
}

export interface ParagraphSearchQuery {
  query: string;
  /** 把 query 当作正则表达式（与 fuzzy 互斥，由调用方保证） */
  regex?: boolean;
  /** 模糊匹配：写法略有出入也算命中 */
  fuzzy?: boolean;
  caseSensitive?: boolean;
  searchIn: ParagraphSearchTarget;
  /** 只要已有译文（当前选用的译文非空）的段落；在计数分页之前过滤 */
  translatedOnly?: boolean;
  limit: number;
  /** 跳过前面多少条命中 */
  offset: number;
  /** desc 时从最后一章的最后一段往前找：长篇里先看到离得最近的用法。默认按阅读顺序 */
  order?: 'asc' | 'desc';
}

export interface ParagraphSearchHit {
  chapter: Chapter;
  /** 段落在章节里的序号 */
  index: number;
  paragraph: Paragraph;
  /** 当前选用的译文；没有时为空字符串 */
  translation: string;
}

/** 正则表达式的长度上限 */
const MAX_PATTERN_LENGTH = 300;
/** 不定次数的开放重复（* + {n,} {n,m}）最多出现几处：防止多项式回溯 */
const MAX_VARIABLE_QUANTIFIERS = 4;
/** 含可选量词（?）在内的总可变回溯量词上限：防止 a?a?a?... 组外组合回溯冻结渲染进程 */
const MAX_TOTAL_BACKTRACK_QUANTIFIERS = 6;

/** 读出 pos 处的重复次数写法（* + ? {n} {n,} {n,m}）；不是的话返回 null */
function readQuantifier(
  source: string,
  pos: number,
): { length: number; repeats: boolean; variable: boolean; optional: boolean } | null {
  const lazy = (length: number) => (source[pos + length] === '?' ? length + 1 : length);
  const ch = source[pos];
  if (ch === '*' || ch === '+')
    return { length: lazy(1), repeats: true, variable: true, optional: false };
  if (ch === '?') return { length: lazy(1), repeats: false, variable: false, optional: true };
  const braces = /^\{(\d+)(,(\d*))?\}/.exec(source.slice(pos));
  if (!braces) return null;
  const min = Number(braces[1]);
  const max = braces[2] === undefined ? min : braces[3] === '' ? Infinity : Number(braces[3]);
  return {
    length: lazy(braces[0].length),
    repeats: max > 1,
    variable: max !== min,
    optional: false,
  };
}

/**
 * 跳过分组起始 `(` 后的语法前缀（`(?:`、`(?=`、`(?!`、`(?<=`、`(?<!`、`(?<name>`、`(?ims-ims:`），
 * 避免前缀里的 `?` 被误识别为可选量词导致合法非捕获/命名分组被错误拒绝。
 */
function skipGroupPrefix(source: string, afterOpenParen: number): number {
  if (source[afterOpenParen] !== '?') return afterOpenParen;
  const next = source[afterOpenParen + 1];
  if (next === ':' || next === '=' || next === '!') return afterOpenParen + 2;
  if (next === '<') {
    const afterLt = source[afterOpenParen + 2];
    if (afterLt === '=' || afterLt === '!') return afterOpenParen + 3;
    const closeAngle = source.indexOf('>', afterOpenParen + 2);
    if (closeAngle !== -1) return closeAngle + 1;
  }
  const modifierMatch = /^\?[a-zA-Z-]*:/.exec(source.slice(afterOpenParen));
  if (modifierMatch) return afterOpenParen + modifierMatch[0].length;
  return afterOpenParen + 1;
}

interface RepetitionScanState {
  variableCount: number;
  optionalCount: number;
  groups: Array<{ hasBacktrackRisk: boolean; lastWasRepeated: boolean }>;
  inClass: boolean;
  lastWasRepeated: boolean;
}

function markTopGroupRisk(state: RepetitionScanState): void {
  const top = state.groups[state.groups.length - 1];
  if (top) top.hasBacktrackRisk = true;
}

function getLastRepeatedFlag(state: RepetitionScanState): boolean {
  const top = state.groups[state.groups.length - 1];
  return top ? top.lastWasRepeated : state.lastWasRepeated;
}

function setLastRepeatedFlag(state: RepetitionScanState, value: boolean): void {
  const top = state.groups[state.groups.length - 1];
  if (top) top.lastWasRepeated = value;
  else state.lastWasRepeated = value;
}

function stepCloseGroup(
  source: string,
  pos: number,
  state: RepetitionScanState,
): { nextPos: number; nested: boolean; adjacent: boolean } {
  const popped = state.groups.pop();
  const innerRisk = popped?.hasBacktrackRisk ?? false;
  const quantifier = readQuantifier(source, pos + 1);
  if (innerRisk && quantifier?.repeats) return { nextPos: pos + 1, nested: true, adjacent: false };
  // 仅追踪可变重复（* / + / {n,} / {n,m}）以检测相邻多项式回溯，避免误判 \d{4}\d{2} 等定长重复
  const isVariableRepeated = Boolean(quantifier?.variable || popped?.lastWasRepeated);
  const adjacent = isVariableRepeated && getLastRepeatedFlag(state);
  if (quantifier?.variable) state.variableCount += 1;
  else if (quantifier?.optional) state.optionalCount += 1;
  if (innerRisk || quantifier?.variable || quantifier?.optional) markTopGroupRisk(state);
  setLastRepeatedFlag(state, isVariableRepeated);
  return { nextPos: pos + 1 + (quantifier?.length ?? 0), nested: false, adjacent };
}

function stepPlainToken(
  source: string,
  pos: number,
  state: RepetitionScanState,
): { nextPos: number; adjacent: boolean } {
  const quantifier = readQuantifier(source, pos);
  if (quantifier) {
    const isVariableRepeated = quantifier.variable;
    const adjacent = isVariableRepeated && getLastRepeatedFlag(state);
    if (quantifier.variable) {
      state.variableCount += 1;
      markTopGroupRisk(state);
    } else if (quantifier.optional) {
      state.optionalCount += 1;
      markTopGroupRisk(state);
    }
    setLastRepeatedFlag(state, isVariableRepeated);
    return { nextPos: pos + quantifier.length, adjacent };
  }
  // 紧跟可变重复量词的单个原子会在下一个字符处消费其量词，保持前序标记以检测相邻可变重复项（如 a+a+）
  const nextQuantifier = readQuantifier(source, pos + 1);
  if (!nextQuantifier?.variable) {
    setLastRepeatedFlag(state, false);
  }
  return { nextPos: pos + 1, adjacent: false };
}

type RepetitionFailure = 'nested' | 'adjacent' | 'backreference';

interface RepetitionScanResult {
  nested: boolean;
  adjacent: boolean;
  backreference: boolean;
  variableCount: number;
  optionalCount: number;
}

function buildScanResult(
  state: RepetitionScanState,
  failure?: RepetitionFailure,
): RepetitionScanResult {
  return {
    nested: failure === 'nested',
    adjacent: failure === 'adjacent',
    backreference: failure === 'backreference',
    variableCount: state.variableCount,
    optionalCount: state.optionalCount,
  };
}

function stepEscapeToken(
  source: string,
  pos: number,
  state: RepetitionScanState,
): { nextPos: number; failure?: RepetitionFailure } {
  const next = source[pos + 1];
  if (!state.inClass && next && (/[1-9]/.test(next) || next === 'k')) {
    return { nextPos: pos + 2, failure: 'backreference' };
  }
  if (!state.inClass && !readQuantifier(source, pos + 2)?.variable) {
    setLastRepeatedFlag(state, false);
  }
  return { nextPos: pos + 2 };
}

function stepClassChar(source: string, pos: number, state: RepetitionScanState): number {
  if (source[pos] === ']') {
    state.inClass = false;
    if (!readQuantifier(source, pos + 1)?.variable) {
      setLastRepeatedFlag(state, false);
    }
  }
  return pos + 1;
}

function stepRepetitionToken(
  source: string,
  pos: number,
  state: RepetitionScanState,
): { nextPos: number; failure?: RepetitionFailure } {
  const ch = source[pos];
  if (ch === '\\') return stepEscapeToken(source, pos, state);
  if (state.inClass) return { nextPos: stepClassChar(source, pos, state) };
  if (ch === '[') {
    state.inClass = true;
    return { nextPos: pos + 1 };
  }
  if (ch === '(') {
    state.groups.push({ hasBacktrackRisk: false, lastWasRepeated: false });
    return { nextPos: skipGroupPrefix(source, pos + 1) };
  }
  if (ch === '|') {
    markTopGroupRisk(state);
    setLastRepeatedFlag(state, false);
    return { nextPos: pos + 1 };
  }
  if (ch === ')') {
    const step = stepCloseGroup(source, pos, state);
    if (step.nested) return { nextPos: step.nextPos, failure: 'nested' };
    if (step.adjacent) return { nextPos: step.nextPos, failure: 'adjacent' };
    return { nextPos: step.nextPos };
  }
  const step = stepPlainToken(source, pos, state);
  return step.adjacent ? { nextPos: step.nextPos, failure: 'adjacent' } : { nextPos: step.nextPos };
}

/**
 * 找出可能大量回溯的写法：
 * - nested：被重复的分组里包含不定次数/可选重复（如 (a+)+、(a?){25}）或交替分支（如 (a|a)+）
 * - adjacent：两个重复分组/可变重复项直接相邻（如 (?:\w+)(?:\w+)!、(.+)(.+)x）
 * - backreference：反向引用（\1..\9 或 \k<name>）
 * - variableCount / optionalCount：开放式与可选重复总数
 */
function inspectRepetition(source: string): RepetitionScanResult {
  const state: RepetitionScanState = {
    variableCount: 0,
    optionalCount: 0,
    groups: [],
    inClass: false,
    lastWasRepeated: false,
  };
  for (let i = 0; i < source.length; ) {
    const step = stepRepetitionToken(source, i, state);
    if (step.failure) return buildScanResult(state, step.failure);
    i = step.nextPos;
  }
  return buildScanResult(state);
}

/** 校验用户/模型提供的正则表达式是否安全（防主线程 ReDoS） */
export function validateSafeRegexPattern(source: string): void {
  if (source.length > MAX_PATTERN_LENGTH) {
    throw new InvalidSearchPatternError(
      `the pattern is longer than ${MAX_PATTERN_LENGTH} characters`,
    );
  }
  const repetition = inspectRepetition(source);
  if (repetition.backreference) {
    throw new InvalidSearchPatternError(
      'backreferences (such as "\\1" or "\\k<name>") can cause catastrophic backtracking; rewrite the pattern without backreferences',
    );
  }
  if (repetition.nested) {
    throw new InvalidSearchPatternError(
      'a repeated group that itself contains alternation or repetition (such as "(a+)+", "(a|a)+", or "(a?){25}") can freeze the app; rewrite the pattern without nested backtracking',
    );
  }
  if (repetition.adjacent) {
    throw new InvalidSearchPatternError(
      'adjacent repeated expressions (such as "(?:\\w+)(?:\\w+)" or "(.+)(.+)") can cause polynomial backtracking; simplify or separate them',
    );
  }
  if (
    repetition.variableCount > MAX_VARIABLE_QUANTIFIERS ||
    repetition.variableCount + repetition.optionalCount > MAX_TOTAL_BACKTRACK_QUANTIFIERS
  ) {
    throw new InvalidSearchPatternError(
      `more than ${MAX_VARIABLE_QUANTIFIERS} open-ended repetitions (* / + / {n,}) or ${MAX_TOTAL_BACKTRACK_QUANTIFIERS} total optional/variable quantifiers in one pattern can freeze the app; split it into simpler searches`,
    );
  }
}

interface CompiledExactMatcher {
  regex?: { source: string; flags: string };
  test?: (text: string) => boolean;
}

function compileExactMatcher(query: ParagraphSearchQuery): CompiledExactMatcher {
  if (query.regex) {
    validateSafeRegexPattern(query.query);
    const flags = query.caseSensitive ? '' : 'i';
    try {
      new RegExp(query.query, flags);
      return { regex: { source: query.query, flags } };
    } catch (error) {
      throw new InvalidSearchPatternError(error instanceof Error ? error.message : String(error));
    }
  }
  if (query.caseSensitive) return { test: (text) => text.includes(query.query) };
  const lowered = query.query.toLowerCase();
  return { test: (text) => text.toLowerCase().includes(lowered) };
}

/** 一章里命中的段落序号 */
async function matchChapterParagraphs(
  paragraphs: readonly Paragraph[],
  language: AppLocale,
  query: ParagraphSearchQuery,
  exact: CompiledExactMatcher,
): Promise<Set<number>> {
  const textsOf = (paragraph: Paragraph): string[] => [
    query.searchIn !== 'translation' ? paragraph.text : '',
    query.searchIn !== 'original' ? selectedTranslationText(paragraph, language) : '',
  ];
  if (query.fuzzy) {
    return new Set(
      fuzzyMatchIndexes(paragraphs, textsOf, query.query, {
        caseSensitive: query.caseSensitive === true,
      }),
    );
  }
  if (exact.regex) {
    const flatTexts: string[] = [];
    const ownerIndexes: number[] = [];
    paragraphs.forEach((paragraph, index) => {
      for (const text of textsOf(paragraph)) {
        if (text.length > 0) {
          flatTexts.push(text);
          ownerIndexes.push(index);
        }
      }
    });
    try {
      const matchedFlat = await matchTextsByRegexWithDeadline(
        flatTexts,
        exact.regex.source,
        exact.regex.flags,
      );
      const hits = new Set<number>();
      for (const flatIndex of matchedFlat) {
        const owner = ownerIndexes[flatIndex];
        if (owner !== undefined) hits.add(owner);
      }
      return hits;
    } catch (error) {
      if (error instanceof RegexMatchTimeoutError) {
        throw new InvalidSearchPatternError(error.message);
      }
      throw new InvalidSearchPatternError(error instanceof Error ? error.message : String(error));
    }
  }
  const hits = new Set<number>();
  paragraphs.forEach((paragraph, index) => {
    if (textsOf(paragraph).some((text) => text.length > 0 && exact.test!(text))) hits.add(index);
  });
  return hits;
}

/**
 * 按卷章顺序搜索段落。多找到一条就能判断「还有更多」，达到上限后不再继续扫描。
 * @throws InvalidSearchPatternError 正则表达式无法解析
 */
export async function searchParagraphs(
  chapters: readonly Chapter[],
  language: AppLocale,
  query: ParagraphSearchQuery,
): Promise<{ hits: ParagraphSearchHit[]; hasMore: boolean }> {
  const exact = compileExactMatcher(query);
  const hits: ParagraphSearchHit[] = [];
  let matchedSoFar = 0;
  const descending = query.order === 'desc';

  for await (const { chapter, paragraphs } of scanChapters(
    descending ? [...chapters].reverse() : chapters,
  )) {
    const matched = await matchChapterParagraphs(paragraphs, language, query, exact);
    const indexes = paragraphs.map((_, index) => index);
    for (const index of descending ? indexes.reverse() : indexes) {
      if (!matched.has(index)) continue;
      const paragraph = paragraphs[index]!;
      const translation = selectedTranslationText(paragraph, language);
      if (query.translatedOnly && !translation.trim()) continue;
      matchedSoFar += 1;
      if (matchedSoFar <= query.offset) continue;
      if (hits.length >= query.limit) return { hits, hasMore: true };
      hits.push({ chapter, index, paragraph, translation });
    }
  }
  return { hits, hasMore: false };
}

export interface KeywordOccurrences {
  keyword: string;
  /** 出现次数；模糊统计时等于命中的段落数 */
  totalCount: number;
  /** 出现过该关键词的段落数 */
  paragraphCount: number;
  /** 各章节的次数，按卷章顺序 */
  chapters: Array<{ chapter: Chapter; count: number }>;
}

/** needle 在 text 中不重叠出现的次数 */
function countSubstring(text: string, needle: string): number {
  let count = 0;
  for (let at = text.indexOf(needle); at !== -1; at = text.indexOf(needle, at + needle.length)) {
    count += 1;
  }
  return count;
}

/**
 * 一章里各命中段落的次数。精确统计数的是不重叠的出现次数；
 * 模糊统计无法可靠地数出同一段里的多处近似写法，每个命中段落计 1 次。
 */
function countPerParagraph(
  sources: readonly string[],
  keyword: string,
  options: { fuzzy?: boolean; caseSensitive: boolean },
): number[] {
  if (options.fuzzy) {
    return fuzzyMatchIndexes(sources, (source) => [source], keyword).map(() => 1);
  }
  const normalize = (text: string): string => (options.caseSensitive ? text : text.toLowerCase());
  const needle = normalize(keyword);
  return sources
    .map((source) => (source ? countSubstring(normalize(source), needle) : 0))
    .filter((count) => count > 0);
}

interface KeywordOccurrenceOptions {
  keywords: readonly string[];
  searchIn: 'original' | 'translation';
  /** 写法略有出入也计入；此时每个命中段落计 1 次 */
  fuzzy?: boolean;
  /**
   * 精确统计是否区分大小写，由调用方明确给出（站内工具区分，外部工具不区分）。
   * 模糊统计本来就容许写法出入，始终不区分大小写。
   */
  caseSensitive: boolean;
}

/**
 * 一次扫描统计多个关键词的出现次数。只统计段落文字（原文或当前选用的译文），
 * 不统计章节上另外保留的原始抓取文本，避免同一段内容算两遍。
 */
export async function countKeywordOccurrences(
  chapters: readonly Chapter[],
  language: AppLocale,
  options: KeywordOccurrenceOptions,
): Promise<KeywordOccurrences[]> {
  const tallies: KeywordOccurrences[] = options.keywords.map((keyword) => ({
    keyword,
    totalCount: 0,
    paragraphCount: 0,
    chapters: [],
  }));

  for await (const { chapter, paragraphs } of scanChapters(chapters)) {
    const sources = paragraphs.map((paragraph) =>
      options.searchIn === 'original'
        ? paragraph.text
        : selectedTranslationText(paragraph, language),
    );
    for (const tally of tallies) {
      const counts = countPerParagraph(sources, tally.keyword, options);
      if (counts.length === 0) continue;
      const chapterTotal = counts.reduce((sum, count) => sum + count, 0);
      tally.totalCount += chapterTotal;
      tally.paragraphCount += counts.length;
      tally.chapters.push({ chapter, count: chapterTotal });
    }
  }
  return tallies;
}
