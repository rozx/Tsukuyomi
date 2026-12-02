import { buildTranslationEdit } from './translation-edit';
import type { AppLocale } from 'src/models/locale';
import type { Chapter, Paragraph, Translation } from 'src/models/novel';
import { BookService } from 'src/services/book-service';
import type {
  ChapterTranslationEditGroup,
  ParagraphTranslationEdit,
} from 'src/services/localization/paragraph-edit';
import { getLanguageTranslation } from 'src/services/localization/selection';
import { CJK_CHAR_CLASS, hasCJK } from 'src/utils/text-utils';
import { refreshBookKeepingOpenChapter } from '../library/book-access';
import { scanChapters } from '../chapters/paragraph-scan';

/**
 * 基底 · 在已选用的译文里批量替换文字。站内 Agent 的 batch_replace_translations、外部 Agent
 * （MCP）的 replace_in_translations 与界面上的查找替换都走这里：先用 planTranslationReplacements
 * 算出要改哪些段落、改成什么（不写入），再用 applyTranslationReplacements 写入。
 *
 * 各处的不同只是选项：外部工具按子串匹配、默认区分大小写、可以预览与续传、默认追加新版本；
 * 站内工具按整词匹配、不区分大小写、就地修改当前选用的版本并校验选用没有变；
 * 界面按子串匹配、不区分大小写、就地修改，可以查找空白，并以正在编辑的文字为准。
 */

/**
 * 怎么算「出现」：
 * - substring：字面子串，出现在哪里都算。
 * - wholeWord：独立的词才算，不碰更长的词的一部分（test 不匹配 testing）。词的边界是文字开头
 *   与结尾、非字母数字的字符、以及中日韩文字；中日韩文字之间没有词的分隔，所以含中日韩文字的
 *   关键词按字面子串处理。
 */
export type KeywordMatchMode = 'substring' | 'wholeWord';

export interface KeywordMatchRule {
  match: KeywordMatchMode;
  caseSensitive: boolean;
  /**
   * 同一个标点的半角、全角等写法视为相同（, 与 ，、" 与 “ ”、… 与三个以上的句点等）。
   * 界面把译文里的符号规范化后显示时，用户照着看到的写法查找，存着的文字可能是另一种写法。
   * 只放宽查找：替换时只换掉命中的片段，替换内容原样写入。默认严格按字面。
   */
  equivalentSymbols?: boolean;
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** 视为同一个标点的各组写法 */
const EQUIVALENT_SYMBOL_GROUPS = [
  ' \u3000',
  ',，',
  '.。',
  '?？',
  '!！',
  ':：',
  ';；',
  '(（',
  ')）',
  '[【',
  ']】',
  '<＜《',
  '>＞》',
  '"“”',
  "'‘’",
  '~～',
  '-－—–',
];

/** 每个标点对应的正则写法：同组的任一写法；省略号另外与三个以上的句点互通 */
const EQUIVALENT_SYMBOL_SOURCES = new Map<string, string>([
  ...EQUIVALENT_SYMBOL_GROUPS.flatMap((group) => {
    const source = `[${group.replace(/[\]\\^[-]/g, '\\$&')}]`;
    return [...group].map((symbol): [string, string] => [symbol, source]);
  }),
  ['…', '(?:…|\\.{3,}|。{3,})'],
]);

/** 关键词本身的正则写法：按字面；放宽标点时把每个标点换成它的各种写法 */
function keywordSource(keyword: string, rule: KeywordMatchRule): string {
  if (!rule.equivalentSymbols) return escapeRegExp(keyword);
  let source = '';
  for (const char of keyword) {
    source += EQUIVALENT_SYMBOL_SOURCES.get(char) ?? escapeRegExp(char);
  }
  return source;
}

/**
 * 整词的边界：前后是文字开头 / 结尾、非字母数字（含组合符）的字符，或中日韩文字。
 * 边界只是前后的条件、不算进命中里，所以相邻两处共用同一个边界字符（如 "test test" 中间的空格）
 * 时两处都能命中。
 */
function buildWholeWordPattern(keyword: string, rule: KeywordMatchRule, flags: string): RegExp {
  const boundary = `[^\\p{L}\\p{N}\\p{M}]|[${CJK_CHAR_CLASS}]`;
  return new RegExp(`(?<=^|${boundary})${keywordSource(keyword, rule)}(?=${boundary}|$)`, flags);
}

/** 含中日韩文字的关键词没有词边界可言，整词与子串是一回事 */
function matchesAsSubstring(keyword: string, rule: KeywordMatchRule): boolean {
  return rule.match === 'substring' || hasCJK(keyword);
}

/** text 里是否出现 keyword */
export function containsKeyword(text: string, keyword: string, rule: KeywordMatchRule): boolean {
  if (!text || !keyword) return false;
  if (matchesAsSubstring(keyword, rule)) {
    if (rule.equivalentSymbols) {
      return new RegExp(keywordSource(keyword, rule), rule.caseSensitive ? '' : 'i').test(text);
    }
    return rule.caseSensitive
      ? text.includes(keyword)
      : text.toLowerCase().includes(keyword.toLowerCase());
  }
  return buildWholeWordPattern(keyword, rule, rule.caseSensitive ? 'u' : 'iu').test(text);
}

/** 一段文字里的一处：起止位置（不含 end） */
export interface TextRange {
  start: number;
  end: number;
}

/**
 * keyword 在 text 里出现的各处，从前到后、不重叠。整词匹配时只是关键词本身，不含前后的边界字符；
 * 放宽标点时命中的片段可以与关键词不等长。查找标出的位置与替换会动的片段都由这里得出。
 */
export function findKeywordRanges(
  text: string,
  keyword: string,
  rule: KeywordMatchRule,
): TextRange[] {
  if (!text || !keyword) return [];
  if (matchesAsSubstring(keyword, rule)) {
    const pattern = new RegExp(keywordSource(keyword, rule), rule.caseSensitive ? 'g' : 'gi');
    return Array.from(text.matchAll(pattern), (found) => ({
      start: found.index,
      end: found.index + found[0].length,
    }));
  }
  const pattern = buildWholeWordPattern(keyword, rule, rule.caseSensitive ? 'gu' : 'giu');
  return Array.from(text.matchAll(pattern), (found) => ({
    start: found.index,
    end: found.index + found[0].length,
  }));
}

/** 把 text 里出现的 keyword 全部换成 replacement（按字面，不解释 $ 占位符），并给出换了几处 */
export function replaceKeyword(
  text: string,
  keyword: string,
  replacement: string,
  rule: KeywordMatchRule,
): { text: string; count: number } {
  const ranges = findKeywordRanges(text, keyword, rule);
  let replaced = '';
  let cursor = 0;
  for (const { start, end } of ranges) {
    replaced += text.slice(cursor, start) + replacement;
    cursor = end;
  }
  return { text: replaced + text.slice(cursor), count: ranges.length };
}

/** 续传位置：下一次从哪一章的哪一段开始 */
export interface ReplacementCursor {
  chapterId: string;
  paragraphId: string;
}

export interface TranslationReplacementQuery extends KeywordMatchRule {
  /**
   * 要替换的写法。给出多个时，每段按顺序取第一个在译文里出现的来替换
   * （一段只替换一种写法）；空白的忽略。
   */
  find: readonly string[];
  /** 只有空白的写法（如一个空格）也照样查找；空字符串始终忽略 */
  matchWhitespace?: boolean;
  replaceWith: string;
  /** 只动这些段落 */
  paragraphIds?: readonly string[];
  /**
   * 这些段落的译文以这里给的为准（界面上正在编辑、还没保存的文字），按段落 ID 给出。
   * 写入时改的仍是段落当前选用的版本；没有选用版本的段落不动。
   */
  translationOverrides?: ReadonlyMap<string, string>;
  /** 每行开头的空白不参与替换（界面不显示行首缩进时，不去动用户看不见的缩进） */
  keepLineIndents?: boolean;
  /** 替换后变成空白的段落也照改；默认跳过并计入 skippedEmpty */
  allowBlankResult?: boolean;
  /** 只动原文包含其中任一词的段落（不区分大小写） */
  originalFilter?: { keywords: readonly string[]; match: KeywordMatchMode };
  /** 最多改多少段；不满足条件、替换后没有变化或会变成空白的段落不占名额 */
  max: number;
  /** 从上一次停下的位置继续 */
  cursor?: ReplacementCursor;
}

export interface PlannedReplacement {
  chapterId: string;
  paragraph: Paragraph;
  /** 计划时段落选用的译文版本（替换的就是它的文字） */
  selected: Translation;
  /** 这一段替换的是哪个写法 */
  keyword: string;
  /** 替换前的文字：选用版本的译文，或调用方给出的还没保存的文字 */
  before: string;
  after: string;
  /** 这一段里替换了几处 */
  count: number;
}

export type TranslationReplacementPlan =
  | {
      ok: true;
      planned: PlannedReplacement[];
      /**
       * 达到上限时还有剩余：下一次从这里继续。替换内容里包含查找内容时（如「王」→「王子」），
       * 从头再扫会把已经替换过的段落再替换一遍，所以要续传而不是重来。
       */
      nextCursor: ReplacementCursor | null;
      /** 因为替换后会变成空白而跳过的段落数 */
      skippedEmpty: number;
    }
  // 续传位置的章节不在范围内，或段落已不在那一章里（章节被改动过）：不猜位置，由调用方重新开始
  | { ok: false; reason: 'CURSOR_NOT_FOUND' };

/** 把一种写法全部换掉；要保留行首缩进时逐行只换缩进之后的部分 */
function replaceInTranslation(
  translation: string,
  keyword: string,
  query: TranslationReplacementQuery,
): { text: string; count: number } {
  if (!query.keepLineIndents) {
    return replaceKeyword(translation, keyword, query.replaceWith, query);
  }
  let count = 0;
  const lines = translation.split('\n').map((line) => {
    const indent = /^\s*/.exec(line)?.[0] ?? '';
    const replaced = replaceKeyword(line.slice(indent.length), keyword, query.replaceWith, query);
    count += replaced.count;
    return indent + replaced.text;
  });
  return { text: lines.join('\n'), count };
}

/** 一段里要做的替换；这一段不用改时返回 null */
function planParagraph(
  translation: string,
  find: readonly string[],
  query: TranslationReplacementQuery,
): { keyword: string; after: string; count: number } | null {
  for (const keyword of find) {
    const replaced = replaceInTranslation(translation, keyword, query);
    if (replaced.count > 0) {
      // 只差大小写的替换可能让文字原样不变：没有变化就不算
      return replaced.text === translation
        ? null
        : { keyword, after: replaced.text, count: replaced.count };
    }
  }
  return null;
}

/** 一次替换里不变的部分：有效的写法、限定的段落、原文条件，供逐段复用 */
interface ReplacementCriteria {
  query: TranslationReplacementQuery;
  language: AppLocale;
  find: string[];
  only: Set<string> | null;
  originalKeywords: string[];
  originalRule: KeywordMatchRule;
}

function compileReplacement(
  query: TranslationReplacementQuery,
  language: AppLocale,
): ReplacementCriteria {
  return {
    query,
    language,
    find: query.find.filter(
      (keyword) => (query.matchWhitespace ? keyword : keyword.trim()).length > 0,
    ),
    only: query.paragraphIds ? new Set(query.paragraphIds) : null,
    originalKeywords: (query.originalFilter?.keywords ?? []).filter(
      (keyword) => keyword.trim().length > 0,
    ),
    originalRule: { match: query.originalFilter?.match ?? 'substring', caseSensitive: false },
  };
}

/**
 * 这一段要改成什么。不在限定的段落里、没有选用的译文、不满足原文条件，
 * 或替换前后没有变化时为 null。
 */
function planParagraphReplacement(
  paragraph: Paragraph,
  criteria: ReplacementCriteria,
): Omit<PlannedReplacement, 'chapterId'> | null {
  const { query, originalKeywords, originalRule } = criteria;
  if (criteria.only && !criteria.only.has(paragraph.id)) return null;
  const selected = getLanguageTranslation(paragraph, criteria.language);
  if (!selected) return null;
  if (
    originalKeywords.length > 0 &&
    !originalKeywords.some((keyword) => containsKeyword(paragraph.text, keyword, originalRule))
  ) {
    return null;
  }
  const before = query.translationOverrides?.get(paragraph.id) ?? selected.translation;
  const replaced = planParagraph(before, criteria.find, query);
  return replaced ? { paragraph, selected, before, ...replaced } : null;
}

/**
 * 扫描给定章节里当前选用的译文，算出要替换的段落（不写入），最多 query.max 段。
 * 没有选用译文的段落不动。
 */
export async function planTranslationReplacements(
  chapters: readonly Chapter[],
  language: AppLocale,
  query: TranslationReplacementQuery,
): Promise<TranslationReplacementPlan> {
  const criteria = compileReplacement(query, language);
  const { cursor } = query;
  const startIndex = cursor ? chapters.findIndex((chapter) => chapter.id === cursor.chapterId) : 0;
  if (startIndex < 0) return { ok: false, reason: 'CURSOR_NOT_FOUND' };
  /** 还没走到续传位置时，要找的那一段 */
  let resumeAt = cursor?.paragraphId;

  const planned: PlannedReplacement[] = [];
  let skippedEmpty = 0;
  for await (const { chapter, paragraphs } of scanChapters(chapters.slice(startIndex))) {
    let remaining = paragraphs;
    if (resumeAt !== undefined) {
      const index = paragraphs.findIndex((paragraph) => paragraph.id === resumeAt);
      if (index < 0) return { ok: false, reason: 'CURSOR_NOT_FOUND' };
      remaining = paragraphs.slice(index);
      resumeAt = undefined;
    }
    for (const paragraph of remaining) {
      const replacement = planParagraphReplacement(paragraph, criteria);
      if (!replacement) continue;
      if (!query.allowBlankResult && !replacement.after.trim()) {
        skippedEmpty += 1;
        continue;
      }
      if (planned.length >= query.max) {
        return {
          ok: true,
          planned,
          nextCursor: { chapterId: chapter.id, paragraphId: paragraph.id },
          skippedEmpty,
        };
      }
      planned.push({ chapterId: chapter.id, ...replacement });
    }
  }
  return { ok: true, planned, nextCursor: null, skippedEmpty };
}

export type ApplyReplacementOptions = (
  | {
      /** 每段追加一个新版本并选用，旧版本保留 */
      mode: 'append';
      /** 记在新版本上的模型 ID */
      modelId: string;
    }
  | {
      /** 就地修改当前选用的版本，不新增版本 */
      mode: 'overwrite';
      /** 要求段落选用的仍是计划时的那个版本，否则整批拒绝（PARAGRAPH_SELECTION_CHANGED） */
      guardSelection?: boolean;
    }
) & {
  /** 要求书的目标语言仍是这个，否则拒绝写入 */
  expectedBookLanguage?: AppLocale;
  /**
   * 写入后刷新书库里的这本书，界面打开着的那一章正文保持已载入（Agent 的工具用）。
   * 界面自己的查找替换按它正在编辑的章节去刷新，不给这一项。
   */
  refreshLibrary?: boolean;
};

function buildReplacementEdit(
  item: PlannedReplacement,
  language: AppLocale,
  options: ApplyReplacementOptions,
): ParagraphTranslationEdit {
  return buildTranslationEdit(item.paragraph, item.after, {
    mode: options.mode,
    language,
    modelId: options.mode === 'append' ? options.modelId : '',
    ...(options.mode === 'overwrite' && options.guardSelection ? { guardSelection: true } : {}),
  });
}

/**
 * 把算好的替换写入存储：各章的修改在同一次写入里完成，段落原文与计划时不一致时整批拒绝。
 * 写入之后按 refreshLibrary 刷新书库；没有要改的段落时什么也不做。
 */
export async function applyTranslationReplacements(
  bookId: string,
  language: AppLocale,
  planned: readonly PlannedReplacement[],
  options: ApplyReplacementOptions,
): Promise<void> {
  if (planned.length === 0) return;
  const editsByChapter = new Map<string, ParagraphTranslationEdit[]>();
  for (const item of planned) {
    const edits = editsByChapter.get(item.chapterId) ?? [];
    edits.push(buildReplacementEdit(item, language, options));
    editsByChapter.set(item.chapterId, edits);
  }
  const groups: ChapterTranslationEditGroup[] = [...editsByChapter.entries()].map(
    ([chapterId, edits]) => ({ chapterId, edits }),
  );
  await BookService.editParagraphTranslationGroups(
    bookId,
    language,
    groups,
    options.expectedBookLanguage,
  );
  if (options.refreshLibrary) await refreshBookKeepingOpenChapter(bookId);
}
