import type { AppLocale } from 'src/models/locale';
import type { Paragraph } from 'src/models/novel';
import { isEmptyParagraph } from 'src/utils/text-utils';
import {
  countChapterProgress,
  isTranslatedForLanguage,
  type ChapterProgress,
} from '../chapters/chapter-progress';
import { buildChunks } from './chunk-formatter';

/**
 * 翻译基底 · 一块取哪些段落：从游标起哪些段落可以取、按段数配额与字符预算取到哪里、
 * 这一块之后还有没有下一块。外部 Agent 的 get_translation_chunk（以及 submit_translations
 * 顺带返回的下一块）经由这里；段数上限、字符预算的默认值与上限由调用方给。
 * 整个响应的字节预算是另一步，见 chunk-budget。
 */

/** untranslated：只取目标语言下还没译的段落；all：取全部非空段落（润色、校对用） */
export type ChunkMode = 'untranslated' | 'all';

export interface ChunkCandidates {
  /** 可以取进这一块的段落，按阅读顺序 */
  candidates: Paragraph[];
  /** 候选段落的 ID → 它在整章段落（含空段落）里的下标 */
  indexById: Map<string, number>;
}

/** 段落在这种取法下算不算候选：空段落不算，untranslated 时已译的不算 */
function isCandidate(paragraph: Paragraph, mode: ChunkMode, language: AppLocale): boolean {
  if (isEmptyParagraph(paragraph.text)) return false;
  return mode === 'all' || !isTranslatedForLanguage(paragraph, language);
}

function candidatesFrom(
  paragraphs: readonly Paragraph[],
  start: number,
  mode: ChunkMode,
  language: AppLocale,
): ChunkCandidates {
  const indexById = new Map<string, number>();
  const candidates: Paragraph[] = [];
  for (let i = start; i < paragraphs.length; i++) {
    const paragraph = paragraphs[i]!;
    if (!isCandidate(paragraph, mode, language)) continue;
    indexById.set(paragraph.id, i);
    candidates.push(paragraph);
  }
  return { candidates, indexById };
}

/**
 * 从游标起的候选段落。untranslated 时游标之后没有、章节前部仍有未译段落（跳过的或提交失败的），
 * 就回绕到最早的未译段落：还有没译的段落时不能让调用方以为这一章已经译完。
 * @param progress 这一章的进度；调用方已经算过时传入，省一次统计
 */
export function collectChunkCandidates(
  paragraphs: readonly Paragraph[],
  language: AppLocale,
  options: { mode: ChunkMode; cursor: number },
  progress: ChapterProgress = countChapterProgress(paragraphs, language),
): ChunkCandidates {
  const found = candidatesFrom(paragraphs, options.cursor, options.mode, language);
  if (
    found.candidates.length === 0 &&
    options.mode === 'untranslated' &&
    progress.remainingUntranslated > 0 &&
    progress.firstUntranslatedIndex !== null
  ) {
    return candidatesFrom(paragraphs, progress.firstUntranslatedIndex, options.mode, language);
  }
  return found;
}

/**
 * 去掉空白、标点与符号后不超过这么多个字的段落算极短段落（「えっ？」「……」、弹幕式的短行），
 * 按半段计入段数上限：它们几乎不占响应和提交的体积，按整段算会让一章拆成很多块。
 */
const SHORT_PARAGRAPH_TEXT_LENGTH = 8;
const SHORT_PARAGRAPH_WEIGHT = 0.5;
const NON_CONTENT = /[\s\p{P}\p{S}]/gu;

/** 一段占段数上限的多少名额：极短段落半个，其余一个 */
export function quotaWeight(paragraph: Pick<Paragraph, 'text'>): number {
  const length = Array.from(paragraph.text.replace(NON_CONTENT, '')).length;
  return length <= SHORT_PARAGRAPH_TEXT_LENGTH ? SHORT_PARAGRAPH_WEIGHT : 1;
}

/** 一组段落合计占多少名额 */
export function totalQuotaWeight(paragraphs: readonly Pick<Paragraph, 'text'>[]): number {
  return paragraphs.reduce((sum, paragraph) => sum + quotaWeight(paragraph), 0);
}

const totalLength = (paragraphs: readonly Paragraph[]) =>
  paragraphs.reduce((sum, paragraph) => sum + paragraph.text.length, 0);

/**
 * 这一块之后只剩很少几段时并入这一块，省掉一轮只有十来段的「取块 → 提交」。
 * 剩下的段数（按名额折算）不超过段数上限的四分之一、并入后合计不超过字符预算的 1.25 倍时才并入。
 */
const TAIL_PARAGRAPH_RATIO = 0.25;
const TAIL_CHARACTER_RATIO = 1.25;

export interface ChunkLimits {
  /** 字符预算（原文字数） */
  chunkSize: number;
  /** 段数上限（极短段落按半段计） */
  maxParagraphs: number;
}

export interface SizedChunk {
  /** 按段数上限与字符预算取出的一块：哪个先到就在哪里结束，第一段总会取到 */
  quota: Paragraph[];
  /** quota 加上可以并入的章末零头；没有可并入的时与 quota 相同 */
  upper: Paragraph[];
}

/** 按顺序取到名额用完为止；第一段总会取到（上限至少为 1，每段最多计 1） */
function takeWithinQuota(paragraphs: readonly Paragraph[], maxParagraphs: number): Paragraph[] {
  const taken: Paragraph[] = [];
  let used = 0;
  for (const paragraph of paragraphs) {
    const weight = quotaWeight(paragraph);
    if (used + weight > maxParagraphs) break;
    used += weight;
    taken.push(paragraph);
  }
  return taken;
}

/** 从候选的开头取出一块，并算出章末零头并入之后的样子 */
export function takeChunkWithinLimits(
  candidates: readonly Paragraph[],
  limits: ChunkLimits,
): SizedChunk {
  if (candidates.length === 0) return { quota: [], upper: [] };
  const byId = new Map(candidates.map((paragraph) => [paragraph.id, paragraph]));
  const withinCharacters = buildChunks([...candidates], limits.chunkSize, (p) => p.text)[0]!
    .paragraphIds.map((id) => byId.get(id))
    .filter((paragraph): paragraph is Paragraph => Boolean(paragraph));
  const quota = takeWithinQuota(withinCharacters, limits.maxParagraphs);

  // 这一块是候选的开头一段，其后的就是剩下的
  const tail = candidates.slice(quota.length);
  const absorbs =
    tail.length > 0 &&
    totalQuotaWeight(tail) <= Math.floor(limits.maxParagraphs * TAIL_PARAGRAPH_RATIO) &&
    totalLength(quota) + totalLength(tail) <= limits.chunkSize * TAIL_CHARACTER_RATIO;
  return { quota, upper: absorbs ? [...quota, ...tail] : quota };
}

export interface ChunkContinuation {
  /** 这一块之后是否还有下一块 */
  hasMore: boolean;
  /**
   * 续取的游标。all：这一块之后的下一个非空段落（没有时为 null）。
   * untranslated：最早的未译段落，也就是这一块提交之前的起点——调用方原样传回这个游标时
   * 不会跳过本块里提交失败的段落。
   */
  nextCursor: number | null;
}

/**
 * 取出这一块之后怎么续取。
 * @param selected 这一块的段落（非空）
 * @param context.indexById 候选段落的下标（collectChunkCandidates 的结果）；省略时在整章里找
 */
export function describeChunkContinuation(
  paragraphs: readonly Paragraph[],
  selected: readonly Paragraph[],
  language: AppLocale,
  context: { mode: ChunkMode; progress: ChapterProgress; indexById?: ReadonlyMap<string, number> },
): ChunkContinuation {
  const { mode, progress } = context;
  if (mode === 'untranslated') {
    return {
      hasMore: progress.remainingUntranslated > selected.length,
      nextCursor: progress.firstUntranslatedIndex,
    };
  }
  const last = selected[selected.length - 1];
  const lastIndex = last
    ? (context.indexById?.get(last.id) ??
      Math.max(
        0,
        paragraphs.findIndex((paragraph) => paragraph.id === last.id),
      ))
    : 0;
  let next: number | null = null;
  for (let i = lastIndex + 1; i < paragraphs.length; i++) {
    if (isCandidate(paragraphs[i]!, mode, language)) {
      next = i;
      break;
    }
  }
  return { hasMore: next !== null, nextCursor: next };
}
