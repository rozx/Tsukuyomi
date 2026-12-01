import type { AppLocale } from 'src/models/locale';
import type { Chapter, Paragraph, Translation } from 'src/models/novel';
import { BookService } from 'src/services/book-service';
import type {
  ChapterTranslationEditGroup,
  ParagraphTranslationEdit,
} from 'src/services/localization/paragraph-edit';
import { getLanguageTranslation } from 'src/services/localization/selection';
import { generateShortId } from 'src/utils/id-generator';
import { CJK_CHAR_CLASS, hasCJK } from 'src/utils/text-utils';
import { scanChapters } from './paragraph-scan';

/**
 * 基底 · 在已选用的译文里批量替换文字。站内 Agent 的 batch_replace_translations 与外部 Agent
 * （MCP）的 replace_in_translations 都走这里：先用 planTranslationReplacements 算出要改哪些段落、
 * 改成什么（不写入），再用 applyTranslationReplacements 写入。
 *
 * 两边的不同只是选项：外部工具按子串匹配、默认区分大小写、可以预览与续传、默认追加新版本；
 * 站内工具按整词匹配、不区分大小写、就地修改当前选用的版本并校验选用没有变。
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
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * 整词的边界：前后是文字开头 / 结尾、非字母数字（含组合符）的字符，或中日韩文字。
 * 前后的边界字符各占一个捕获组，替换时原样放回。
 */
function buildWholeWordPattern(keyword: string, flags: string): RegExp {
  const boundary = `[^\\p{L}\\p{N}\\p{M}]|[${CJK_CHAR_CLASS}]`;
  return new RegExp(`(^|${boundary})${escapeRegExp(keyword)}(${boundary}|$)`, flags);
}

/** 含中日韩文字的关键词没有词边界可言，整词与子串是一回事 */
function matchesAsSubstring(keyword: string, rule: KeywordMatchRule): boolean {
  return rule.match === 'substring' || hasCJK(keyword);
}

/** text 里是否出现 keyword */
export function containsKeyword(text: string, keyword: string, rule: KeywordMatchRule): boolean {
  if (!text || !keyword) return false;
  if (matchesAsSubstring(keyword, rule)) {
    return rule.caseSensitive
      ? text.includes(keyword)
      : text.toLowerCase().includes(keyword.toLowerCase());
  }
  return buildWholeWordPattern(keyword, rule.caseSensitive ? 'u' : 'iu').test(text);
}

/** 把 text 里出现的 keyword 全部换成 replacement（按字面，不解释 $ 占位符），并给出换了几处 */
export function replaceKeyword(
  text: string,
  keyword: string,
  replacement: string,
  rule: KeywordMatchRule,
): { text: string; count: number } {
  if (!text || !keyword) return { text, count: 0 };
  let count = 0;
  if (matchesAsSubstring(keyword, rule)) {
    const pattern = new RegExp(escapeRegExp(keyword), rule.caseSensitive ? 'g' : 'gi');
    const replaced = text.replace(pattern, () => {
      count += 1;
      return replacement;
    });
    return { text: replaced, count };
  }
  const pattern = buildWholeWordPattern(keyword, rule.caseSensitive ? 'gu' : 'giu');
  const replaced = text.replace(pattern, (_match, before: string, after: string) => {
    count += 1;
    return `${before}${replacement}${after}`;
  });
  return { text: replaced, count };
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
  replaceWith: string;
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

/** 一段里要做的替换；这一段不用改时返回 null */
function planParagraph(
  translation: string,
  find: readonly string[],
  query: TranslationReplacementQuery,
): { keyword: string; after: string; count: number } | null {
  for (const keyword of find) {
    const replaced = replaceKeyword(translation, keyword, query.replaceWith, query);
    if (replaced.count > 0) {
      // 只差大小写的替换可能让文字原样不变：没有变化就不算
      return replaced.text === translation
        ? null
        : { keyword, after: replaced.text, count: replaced.count };
    }
  }
  return null;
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
  const find = query.find.filter((keyword) => keyword.trim().length > 0);
  const originalKeywords = (query.originalFilter?.keywords ?? []).filter(
    (keyword) => keyword.trim().length > 0,
  );
  const originalRule: KeywordMatchRule = {
    match: query.originalFilter?.match ?? 'substring',
    caseSensitive: false,
  };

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
      const selected = getLanguageTranslation(paragraph, language);
      if (!selected) continue;
      if (
        originalKeywords.length > 0 &&
        !originalKeywords.some((keyword) => containsKeyword(paragraph.text, keyword, originalRule))
      ) {
        continue;
      }
      const replaced = planParagraph(selected.translation, find, query);
      if (!replaced) continue;
      if (!replaced.after.trim()) {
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
      planned.push({
        chapterId: chapter.id,
        paragraph,
        selected,
        before: selected.translation,
        ...replaced,
      });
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
};

function buildReplacementEdit(
  item: PlannedReplacement,
  language: AppLocale,
  options: ApplyReplacementOptions,
): ParagraphTranslationEdit {
  const target = { paragraphId: item.paragraph.id, originalText: item.paragraph.text };
  if (options.mode === 'append') {
    return {
      ...target,
      type: 'append',
      translation: {
        id: generateShortId(),
        translation: item.after,
        aiModelId: options.modelId,
        language,
      },
      selectNew: true,
    };
  }
  return {
    ...target,
    type: 'update',
    translationId: item.selected.id,
    text: item.after,
    ...(options.guardSelection ? { expectedSelectedTranslationId: item.selected.id } : {}),
  };
}

/**
 * 把算好的替换写入存储：各章的修改在同一次写入里完成，段落原文与计划时不一致时整批拒绝。
 * 只负责写入；刷新书库里这本书由调用方按各自的界面去做。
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
}
