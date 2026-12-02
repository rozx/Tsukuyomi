import type { AppLocale } from 'src/models/locale';
import type { Chapter, Novel, Paragraph } from 'src/models/novel';
import { FullTextIndexService } from 'src/services/full-text-index-service';
import { listBookChapters } from 'src/utils/book-chapters';
import { isEmptyOrSymbolOnly } from 'src/utils/text-utils';
import { listChaptersBefore } from '../chunk/chunk-context';
import { fuzzyMatchIndexes } from '../tooling/keyword-match';
import {
  InvalidSearchPatternError,
  scanChapters,
  selectedTranslationText,
  validateSafeRegexPattern,
} from './paragraph-scan';
import { matchTextsByRegexWithDeadline } from './regex-worker-matcher';
import {
  containsKeyword,
  replaceKeyword,
  type KeywordMatchRule,
} from '../translation/translation-replace';

/**
 * 基底 · 段落搜索：站内 Agent 的工具（find_paragraph_by_keywords、search_paragraphs_by_regex）
 * 与外部 Agent（MCP）的工具（search_paragraphs）都走 searchBookParagraphs；界面在打开着的
 * 那一章里查找走 searchLoadedParagraphs（段落已在内存里，结果要随输入即时更新，所以是同步的），
 * 在命中的文字里标出位置走 findKeywordMatchRanges。
 *
 * 怎么算命中、怎么算「已有译文」、只有符号的段落算不算，只在这里写一次；
 * 各处只决定各自的选项（匹配方式、搜原文还是译文、范围、上限、用哪种引擎）。
 */

export type ParagraphSearchTarget = 'original' | 'translation' | 'both';

/** 怎么匹配：任一关键词（子串或模糊），或一条正则表达式 */
export type ParagraphMatcher =
  | {
      kind: 'keywords';
      /** 任一命中即可；空白的词忽略 */
      keywords: readonly string[];
      /** 模糊匹配：写法略有出入也算命中 */
      fuzzy?: boolean;
      caseSensitive?: boolean;
      /** 同一个标点的半角、全角等写法视为相同（见 KeywordMatchRule）；模糊匹配时不起作用 */
      equivalentSymbols?: boolean;
      /** 只有空白的词（如一个空格）也照样查找；空字符串始终忽略 */
      matchWhitespace?: boolean;
    }
  | { kind: 'regex'; pattern: string; caseSensitive?: boolean };

/**
 * 用哪种方式找：
 * - scan：按卷章顺序线性扫描，正文不在内存里的章节分批从存储读取。结果按阅读顺序
 *   （或倒序），可以用 offset 翻页。
 * - index：先问全文索引，只读取有命中的章节，长篇里找少见的词更快。命中多于上限时
 *   取哪几条由索引的相关度决定，结果保持索引给出的顺序，不支持翻页。索引只会做
 *   不区分大小写的子串匹配，其余匹配方式以及索引不可用时都退回线性扫描。
 */
export type ParagraphSearchEngine =
  | {
      kind: 'scan';
      /** desc 时从最后一章的最后一段往前找：长篇里先看到离得最近的用法。默认按阅读顺序 */
      order?: 'asc' | 'desc';
      /** 跳过前面多少条命中 */
      offset?: number;
    }
  | { kind: 'index'; book: Novel };

export interface ParagraphSearchRequest {
  match: ParagraphMatcher;
  /** match 在哪一侧找：原文、当前选用的译文，或两边任一 */
  searchIn: ParagraphSearchTarget;
  /** 另外要求当前选用的译文包含其中任一词（不区分大小写的子串） */
  translationKeywords?: readonly string[];
  /** 只要已有译文的段落（当前选用的译文非空白） */
  translatedOnly?: boolean;
  /** 跳过原文为空或只有符号的段落 */
  skipSymbolOnly?: boolean;
  /** 最多返回多少条；以上各项过滤都在计数之前 */
  limit: number;
  engine: ParagraphSearchEngine;
}

export interface ParagraphSearchHit {
  chapter: Chapter;
  /** 段落在章节里的序号 */
  index: number;
  paragraph: Paragraph;
  /** 当前选用的译文；没有时为空字符串 */
  translation: string;
}

export interface ParagraphSearchOutcome {
  hits: ParagraphSearchHit[];
  /** 上限之外还有命中 */
  hasMore: boolean;
}

/** 在已经在内存里的一组段落里搜索：条件与全书搜索相同，只能按关键词（正则要在 Worker 里异步执行） */
interface LoadedParagraphSearchRequest extends Omit<
  ParagraphSearchRequest,
  'match' | 'limit' | 'engine'
> {
  match: KeywordMatcher;
  /** 这些段落的译文以这里给的为准（界面上正在编辑、还没保存的文字），按段落 ID 给出 */
  translationOverrides?: ReadonlyMap<string, string>;
}

export type ChapterScopeResult =
  | { ok: true; chapters: Chapter[] }
  | { ok: false; reason: 'CHAPTER_NOT_FOUND' | 'VOLUME_NOT_FOUND'; id: string }
  | { ok: false; reason: 'CONFLICTING_SCOPE' };

/**
 * 确定扫描范围（搜索、词频统计、批量替换共用）：不限定时是全书，按卷章顺序。
 * 可以只限定一章；或只搜某一卷、只搜某一章之前的章节（两者可以同时用，但都不能与限定一章同用）。
 */
export function resolveChapterScope(
  book: Pick<Novel, 'volumes'>,
  scope: { chapterId?: string; volumeId?: string; beforeChapterId?: string },
): ChapterScopeResult {
  const volumes = book.volumes ?? [];
  const all = listBookChapters(book);
  const { chapterId, volumeId, beforeChapterId } = scope;

  if (chapterId) {
    const chapter = all.find((entry) => entry.id === chapterId);
    if (!chapter) return { ok: false, reason: 'CHAPTER_NOT_FOUND', id: chapterId };
    if (volumeId || beforeChapterId) return { ok: false, reason: 'CONFLICTING_SCOPE' };
    return { ok: true, chapters: [chapter] };
  }

  let chapters = all;
  if (beforeChapterId) {
    if (!all.some((entry) => entry.id === beforeChapterId)) {
      return { ok: false, reason: 'CHAPTER_NOT_FOUND', id: beforeChapterId };
    }
    chapters = listChaptersBefore(book, beforeChapterId);
  }
  if (volumeId) {
    const volume = volumes.find((entry) => entry.id === volumeId);
    if (!volume) return { ok: false, reason: 'VOLUME_NOT_FOUND', id: volumeId };
    const inVolume = new Set((volume.chapters ?? []).map((entry) => entry.id));
    chapters = chapters.filter((entry) => inVolume.has(entry.id));
  }
  return { ok: true, chapters };
}

/** 一次搜索里不变的部分：匹配方式校验、编译一次，供逐章复用 */
interface CompiledSearch {
  request: Omit<ParagraphSearchRequest, 'limit' | 'engine'>;
  language: AppLocale;
  /** 有效的关键词（已去掉空白的词）；正则搜索时为空 */
  keywords: string[];
  /** 正则搜索时的表达式与标志 */
  regex?: { source: string; flags: string };
  /** 译文关键词（小写） */
  translationNeedles: string[];
  /** 以调用方给出的文字为准的译文（按段落 ID） */
  translationOverrides?: ReadonlyMap<string, string> | undefined;
}

type KeywordMatcher = Extract<ParagraphMatcher, { kind: 'keywords' }>;

/** 有效的关键词：空字符串始终忽略，只有空白的词在要求查找空白时才留下 */
function effectiveKeywords(match: KeywordMatcher): string[] {
  return match.keywords.filter(
    (keyword) => (match.matchWhitespace ? keyword : keyword.trim()).length > 0,
  );
}

/** 子串怎么算出现与译文替换是同一个函数（containsKeyword / replaceKeyword）：查到的就是替换会动的 */
function substringRule(match: ParagraphMatcher): KeywordMatchRule {
  return {
    match: 'substring',
    caseSensitive: match.caseSensitive === true,
    equivalentSymbols: match.kind === 'keywords' && match.equivalentSymbols === true,
  };
}

function compileSearch(request: CompiledSearch['request'], language: AppLocale): CompiledSearch {
  const translationNeedles = (request.translationKeywords ?? [])
    .filter((keyword) => keyword.trim().length > 0)
    .map((keyword) => keyword.toLowerCase());
  const { match } = request;
  if (match.kind === 'keywords') {
    return { request, language, keywords: effectiveKeywords(match), translationNeedles };
  }
  validateSafeRegexPattern(match.pattern);
  const flags = match.caseSensitive ? '' : 'i';
  try {
    new RegExp(match.pattern, flags);
  } catch (error) {
    throw new InvalidSearchPatternError(error instanceof Error ? error.message : String(error));
  }
  return {
    request,
    language,
    keywords: [],
    regex: { source: match.pattern, flags },
    translationNeedles,
  };
}

/** 段落当前选用的译文；调用方另外给了文字的段落以给的为准 */
function translationOf(paragraph: Paragraph, search: CompiledSearch): string {
  return (
    search.translationOverrides?.get(paragraph.id) ??
    selectedTranslationText(paragraph, search.language)
  );
}

/** 与匹配方式无关的条件：译文关键词、只要已有译文、跳过只有符号的段落 */
function passesFilters(paragraph: Paragraph, search: CompiledSearch): boolean {
  const { request, translationNeedles } = search;
  if (request.skipSymbolOnly && isEmptyOrSymbolOnly(paragraph.text)) return false;
  if (!request.translatedOnly && translationNeedles.length === 0) return true;
  const translation = translationOf(paragraph, search);
  if (!translation) return false;
  if (translationNeedles.length === 0) return true;
  const lowered = translation.toLowerCase();
  return translationNeedles.some((needle) => lowered.includes(needle));
}

/** 段落参与匹配的文字：按搜索目标取原文、当前选用的译文，空的不算 */
function matchTexts(paragraph: Paragraph, search: CompiledSearch): string[] {
  const { searchIn } = search.request;
  return [
    searchIn !== 'translation' ? paragraph.text : '',
    searchIn !== 'original' ? translationOf(paragraph, search) : '',
  ].filter((text) => text.length > 0);
}

/** 正则一律交给隔离的 Worker（带超时）执行；超时或 Worker 不可用都按搜索词有问题报出 */
async function matchByRegex(
  candidates: readonly Paragraph[],
  search: CompiledSearch,
  regex: { source: string; flags: string },
): Promise<Set<Paragraph>> {
  const flatTexts: string[] = [];
  const owners: Paragraph[] = [];
  for (const paragraph of candidates) {
    for (const text of matchTexts(paragraph, search)) {
      flatTexts.push(text);
      owners.push(paragraph);
    }
  }
  try {
    const matched = await matchTextsByRegexWithDeadline(flatTexts, regex.source, regex.flags);
    return new Set(matched.flatMap((flatIndex) => owners[flatIndex] ?? []));
  } catch (error) {
    throw new InvalidSearchPatternError(error instanceof Error ? error.message : String(error));
  }
}

function matchByKeywords(candidates: readonly Paragraph[], search: CompiledSearch): Set<Paragraph> {
  const { match } = search.request;
  const caseSensitive = match.caseSensitive === true;
  const textsOf = (paragraph: Paragraph): string[] => matchTexts(paragraph, search);
  if (match.kind === 'keywords' && match.fuzzy) {
    return new Set(
      search.keywords.flatMap((keyword) =>
        fuzzyMatchIndexes(candidates, textsOf, keyword, { caseSensitive }).map(
          (index) => candidates[index]!,
        ),
      ),
    );
  }
  const rule = substringRule(match);
  return new Set(
    candidates.filter((paragraph) =>
      textsOf(paragraph).some((text) =>
        search.keywords.some((keyword) => containsKeyword(text, keyword, rule)),
      ),
    ),
  );
}

/** 一组段落里命中的那些：先按过滤条件筛掉不可能的，再做匹配 */
async function matchParagraphs(
  paragraphs: readonly Paragraph[],
  search: CompiledSearch,
): Promise<Set<Paragraph>> {
  const candidates = paragraphs.filter((paragraph) => passesFilters(paragraph, search));
  if (candidates.length === 0) return new Set();
  if (search.regex) return matchByRegex(candidates, search, search.regex);
  if (search.keywords.length === 0) return new Set();
  return matchByKeywords(candidates, search);
}

/**
 * 在已经在内存里的一组段落里按关键词搜索，按原有顺序给出命中的段落及其序号。
 * 同步完成：界面的查找结果是随输入即时重算的，不能等章节读取或 Worker。
 */
export function searchLoadedParagraphs(
  paragraphs: readonly Paragraph[],
  language: AppLocale,
  request: LoadedParagraphSearchRequest,
): Array<{ index: number; paragraph: Paragraph }> {
  const search: CompiledSearch = {
    ...compileSearch(request, language),
    translationOverrides: request.translationOverrides,
  };
  if (search.keywords.length === 0) return [];
  const matched = matchByKeywords(
    paragraphs.filter((paragraph) => passesFilters(paragraph, search)),
    search,
  );
  return paragraphs.flatMap((paragraph, index) =>
    matched.has(paragraph) ? [{ index, paragraph }] : [],
  );
}

/** 一段文字里的一处：起止位置（不含 end） */
export interface TextRange {
  start: number;
  end: number;
}

/** 文字里没有出现的一个字符：替换时用它标出命中的位置 */
function unusedMarker(text: string): string {
  // 私用区的字符正文里几乎不会有；真有的话换下一个
  for (let code = 0xe000; ; code += 1) {
    const marker = String.fromCharCode(code);
    if (!text.includes(marker)) return marker;
  }
}

/**
 * 一个关键词在 text 里出现的各处，从前到后、不重叠。位置由 replaceKeyword 反推：把每处命中
 * 换成一个标记，标记之间剩下的就是没命中的文字——标出的与替换会动的因此是同一批片段。
 */
function keywordRanges(text: string, keyword: string, rule: KeywordMatchRule): TextRange[] {
  const marker = unusedMarker(text);
  const marked = replaceKeyword(text, keyword, marker, rule);
  if (marked.count === 0) return [];
  /** 各处命中之前、之间、之后没被换掉的文字 */
  const gaps = marked.text.split(marker);
  const matchedLength = text.length - gaps.reduce((sum, gap) => sum + gap.length, 0);
  // 命中的文字不会比关键词短（同一标点的各种写法至少一个字符），总长刚好是「处数 × 关键词长度」
  // 时每处都与关键词等长；放宽标点后长短不一（省略号对连着的句点）时逐处确定结尾
  const sameLength = matchedLength === marked.count * keyword.length;

  const ranges: TextRange[] = [];
  let start = gaps[0]!.length;
  for (let next = 1; next < gaps.length; next += 1) {
    let end = start + keyword.length;
    if (!sameLength) {
      // 这处命中在哪里结束：从那里往后的文字单独做一遍替换，应当正好是整段替换后剩下的部分
      const rest = gaps.slice(next).join(marker);
      end = start + 1;
      while (
        end < text.length &&
        !(
          text.startsWith(gaps[next]!, end) &&
          replaceKeyword(text.slice(end), keyword, marker, rule).text === rest
        )
      ) {
        end += 1;
      }
    }
    ranges.push({ start, end });
    start = end + gaps[next]!.length;
  }
  return ranges;
}

/**
 * 一段文字里命中关键词的各处（起止位置，从前到后；多个关键词的命中合在一起，重叠的并成一段）。
 * 匹配方式与选项和 searchLoadedParagraphs 是同一套：它在这段文字里查得到，这里就标得出；
 * 界面用它在查找结果里标出命中的片段。模糊匹配没有确切的命中片段，返回空。
 */
export function findKeywordMatchRanges(text: string, match: KeywordMatcher): TextRange[] {
  if (!text || match.fuzzy) return [];
  const rule = substringRule(match);
  const found = effectiveKeywords(match)
    .flatMap((keyword) => keywordRanges(text, keyword, rule))
    .sort((a, b) => a.start - b.start || a.end - b.end);
  const merged: TextRange[] = [];
  for (const range of found) {
    const last = merged.at(-1);
    if (last && range.start < last.end) last.end = Math.max(last.end, range.end);
    else merged.push(range);
  }
  return merged;
}

/** 线性扫描：多找到一条就能判断「还有更多」，达到上限后不再继续读取章节 */
async function scanForHits(
  chapters: readonly Chapter[],
  search: CompiledSearch,
  limit: number,
  paging: { order?: 'asc' | 'desc'; offset?: number },
): Promise<ParagraphSearchOutcome> {
  const offset = paging.offset ?? 0;
  const descending = paging.order === 'desc';
  const hits: ParagraphSearchHit[] = [];
  let matchedSoFar = 0;

  for await (const { chapter, paragraphs } of scanChapters(
    descending ? [...chapters].reverse() : chapters,
  )) {
    const matched = await matchParagraphs(paragraphs, search);
    if (matched.size === 0) continue;
    const indexes = paragraphs.map((_, index) => index);
    for (const index of descending ? indexes.reverse() : indexes) {
      const paragraph = paragraphs[index]!;
      if (!matched.has(paragraph)) continue;
      matchedSoFar += 1;
      if (matchedSoFar <= offset) continue;
      if (hits.length >= limit) return { hits, hasMore: true };
      hits.push({
        chapter,
        index,
        paragraph,
        translation: selectedTranslationText(paragraph, search.language),
      });
    }
  }
  return { hits, hasMore: false };
}

/** 索引一次最多要多少条候选的上限：过滤掉的太多时逐步放宽到这里为止 */
const MAX_INDEX_CANDIDATES = 4096;

/**
 * 从全文索引取候选，再按同一套规则核对。索引不可用或出错时返回 null，由调用方改用线性扫描。
 * 索引自己会按搜索目标、译文关键词、是否已有译文、单章范围过滤；这里核对是为了
 * 让命中规则只有一份，并处理索引不认识的条件（多章范围、只有符号的段落）。
 */
async function searchIndexForHits(
  book: Novel,
  chapters: readonly Chapter[],
  search: CompiledSearch,
  limit: number,
): Promise<ParagraphSearchOutcome | null> {
  const { request, language } = search;
  const inScope = new Set(chapters.map((chapter) => chapter.id));
  const wanted = limit + 1;
  try {
    if (!(await FullTextIndexService.loadIndex(book.id, book))) return null;
    for (let maxResults = wanted; ; maxResults *= 4) {
      const candidates = await FullTextIndexService.search(book.id, search.keywords, {
        novel: book,
        language,
        searchInOriginal: request.searchIn !== 'translation',
        searchInTranslations: request.searchIn !== 'original',
        translationKeywords: [...(request.translationKeywords ?? [])],
        onlyWithTranslation: request.translatedOnly === true,
        maxResults,
        ...(chapters.length === 1 ? { chapterId: chapters[0]!.id } : {}),
      });
      const scoped = candidates.filter((candidate) => inScope.has(candidate.chapter.id));
      const matched = await matchParagraphs(
        scoped.map((candidate) => candidate.paragraph),
        search,
      );
      const kept = scoped.filter((candidate) => matched.has(candidate.paragraph));
      const exhausted = candidates.length < maxResults || maxResults >= MAX_INDEX_CANDIDATES;
      if (kept.length < wanted && !exhausted) continue;
      return {
        hits: kept.slice(0, limit).map((candidate) => ({
          chapter: candidate.chapter,
          index: candidate.paragraphIndex,
          paragraph: candidate.paragraph,
          translation: selectedTranslationText(candidate.paragraph, language),
        })),
        hasMore: kept.length > limit,
      };
    }
  } catch (error) {
    console.warn('Full-text index search failed, falling back to linear scan:', error);
    return null;
  }
}

/** 全文索引能替代线性扫描的情形：不区分大小写的关键词子串匹配，严格按字面、不找空白 */
function indexCanServe(search: CompiledSearch): boolean {
  const { match } = search.request;
  return (
    match.kind === 'keywords' &&
    !match.fuzzy &&
    !match.caseSensitive &&
    !match.equivalentSymbols &&
    !match.matchWhitespace &&
    search.keywords.length > 0
  );
}

/**
 * 在给定章节里搜索段落（章节范围用 resolveChapterScope 确定）。
 * @throws InvalidSearchPatternError 正则表达式无法解析、可能卡死，或执行超时
 */
export async function searchBookParagraphs(
  chapters: readonly Chapter[],
  language: AppLocale,
  request: ParagraphSearchRequest,
): Promise<ParagraphSearchOutcome> {
  const search = compileSearch(request, language);
  const { engine } = request;
  if (engine.kind === 'index' && indexCanServe(search)) {
    const indexed = await searchIndexForHits(engine.book, chapters, search, request.limit);
    if (indexed) return indexed;
  }
  return scanForHits(chapters, search, request.limit, engine.kind === 'scan' ? engine : {});
}
