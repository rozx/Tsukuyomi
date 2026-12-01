import type { AppLocale } from 'src/models/locale';
import type { Chapter, CharacterSetting, Novel, Paragraph, Terminology } from 'src/models/novel';
import { ChapterContentService } from 'src/services/chapter-content-service';
import { getNameTranslation } from 'src/services/localization/selection';
import {
  findUniqueCharactersInText,
  findUniqueTermsInText,
  matchCharactersInText,
  matchTermsInText,
} from 'src/utils/text-matcher';
import { listChaptersBefore } from './chunk-context';
import { selectedTranslationText } from './paragraph-scan';

/**
 * 提交译文时顺手做的机械校验：装饰符号与引号有没有丢、有没有凭空多出破折号或引号、
 * 引号是否成对、有没有残留假名、命中的术语与角色译名有没有用上。
 *
 * 只是提醒，不拦截写入：这些都是逐字比对就能发现的问题，交给程序比让 Agent 复核时肉眼去找可靠；
 * 是否真的有问题仍由 Agent 判断（译者有意把名字换成代词、书籍另有标点约定等）。
 * 宁可漏报也不误报：误报多了，提示就没人看了。
 */

/** 一次提交最多列出这么多段的提示，其余只报数量：提示本身占提交结果的体积 */
export const MAX_REVIEW_HINTS = 10;

export interface SubmittedTranslation {
  id: string;
  original: string;
  translation: string;
}

export interface ReviewOptions {
  /**
   * 用来看这本书引号写法的已有译文：本章里这次提交之外的段落，本章译文还少时再带上上一章的。
   * 不含本次提交的段落：整批都改成弯引号时，不能拿它自己当作「多数的写法」。
   */
  referenceParagraphs: readonly Paragraph[];
  language: AppLocale;
  terms: readonly Terminology[];
  characters: readonly CharacterSetting[];
  /**
   * 调用方自己强制保留原文引号（站内提交会把被改写的「」还原，丢了引号的段落直接拒收）：
   * 不再比较引号写法。
   */
  quotesEnforced?: boolean;
}

/** 必须原样保留的装饰符号 */
const DECORATIVE_SYMBOLS = /[♡♥❤♪♫♬☆★◆◇■□●○◎▲△▼▽※†‡]/gu;
const REPEATED_MIDDLE_DOTS = /・{2,}/;

/** 成对的引号与括号 */
const BRACKET_PAIRS: ReadonlyArray<readonly [open: string, close: string]> = [
  ['「', '」'],
  ['『', '』'],
  ['“', '”'],
  ['【', '】'],
  ['《', '》'],
  ['〈', '〉'],
  ['（', '）'],
  ['(', ')'],
];

const CORNER_QUOTE = /[「『]/;
const CURLY_QUOTE = /[“”‘"]/;
/** 原文里算作「已经有引号或括号」的字符：有其中任何一个时，译文里的引号不算凭空多出 */
const SOURCE_QUOTE_LIKE = /[「」『』“”‘’"'《》〈〉【】（）()［］[\]〝〟]/;
const ADDED_QUOTE = /[“”"「」『』]/;
const TRANSLATION_DASH = /—+|―+|─+|–+/;
/**
 * 原文里可以对应译文破折号的写法：各种破折号、波浪线，以及拖长音
 * （连续的长音符、平假名后面的长音符、后面不再接片假名的长音符）。
 * 片假名词中间的长音符（ゲート）不算。
 */
const SOURCE_DASH_LIKE = /[—―─–‐‑‒〜～~]|-{2,}|ー{2,}|[ぁ-ゖ]ー|ー(?![ァ-ヺ])/;
/** 成串的假名；单个的假名（「の」、颜文字里的ノ、ツ）不算 */
const KANA_RUN = /[ぁ-ゖァ-ヺ][ぁ-ゖァ-ヺー]+/;
const VARIANT_SEPARATORS = /[/／|｜、，,;；]/;
const NAME_PART_SEPARATORS = /[\s·・=＝]+/;
const PARENTHESIZED = /[（(]([^）)]*)[）)]/g;

const count = (text: string, char: string): number => text.split(char).length - 1;

/** 原文里的装饰符号、【】与重复的中黑点在译文里少了哪些 */
function missingSymbols(original: string, translation: string, language: AppLocale): string[] {
  const missing: string[] = [];
  for (const symbol of new Set(original.match(DECORATIVE_SYMBOLS) ?? [])) {
    if (count(translation, symbol) < count(original, symbol)) missing.push(symbol);
  }
  // 英文译文按英文的习惯写括号，不要求保留【】
  if (language !== 'en-US' && count(translation, '【') < count(original, '【'))
    missing.push('【】');
  if (REPEATED_MIDDLE_DOTS.test(original) && !REPEATED_MIDDLE_DOTS.test(translation)) {
    missing.push('・・');
  }
  return missing;
}

type QuoteStyle = 'corner' | 'curly' | 'none';

function quoteStyleOf(translation: string): QuoteStyle {
  if (CORNER_QUOTE.test(translation)) return 'corner';
  return CURLY_QUOTE.test(translation) ? 'curly' : 'none';
}

/**
 * 已有译文里，原文带「」『』的段落多数是保留还是换成了弯引号。
 * 一样多或没有样本时按内置规则（保留）算。
 */
function dominantQuoteStyle(
  paragraphs: readonly Paragraph[],
  language: AppLocale,
): 'corner' | 'curly' {
  let corner = 0;
  let curly = 0;
  for (const paragraph of paragraphs) {
    if (!CORNER_QUOTE.test(paragraph.text)) continue;
    const style = quoteStyleOf(selectedTranslationText(paragraph, language));
    if (style === 'corner') corner += 1;
    else if (style === 'curly') curly += 1;
  }
  return curly > corner ? 'curly' : 'corner';
}

function quoteIssue(
  original: string,
  translation: string,
  language: AppLocale,
  dominant: 'corner' | 'curly',
): string | null {
  if (!CORNER_QUOTE.test(original)) return null;
  const style = quoteStyleOf(translation);
  if (style === 'none') {
    return 'the source has dialogue quotes (「」) but the translation has none.';
  }
  // 英文译文用英文引号是目标格式，不与中文的写法比
  if (language === 'en-US' || style === dominant) return null;
  return style === 'curly'
    ? '「」 was changed to “”, while most translations in this chapter keep 「」.'
    : '「」 was kept, while most translations in this chapter use “”.';
}

function addedPunctuationIssues(
  original: string,
  translation: string,
  language: AppLocale,
): string[] {
  const issues: string[] = [];
  // 英文译文按英文的习惯用破折号断句，不算凭空多出
  const dash = language === 'en-US' ? undefined : translation.match(TRANSLATION_DASH)?.[0];
  if (dash && !SOURCE_DASH_LIKE.test(original)) {
    issues.push(`the translation adds a dash (${dash}) the source does not have.`);
  }
  if (!SOURCE_QUOTE_LIKE.test(original) && ADDED_QUOTE.test(translation)) {
    const quotes = CORNER_QUOTE.test(translation) ? '「」' : /[“”]/.test(translation) ? '“”' : '""';
    issues.push(`the translation adds quotation marks (${quotes}) the source does not have.`);
  }
  return issues;
}

/** 译文里不成对的引号、括号；原文本身就不成对（跨段的对白）时不检查 */
function unbalancedPairs(original: string, translation: string): string[] {
  const unbalanced = (text: string): string[] =>
    BRACKET_PAIRS.filter(([open, close]) => count(text, open) !== count(text, close)).map(
      ([open, close]) => `${open}${close}`,
    );
  if (unbalanced(original).length > 0) return [];
  const pairs = unbalanced(translation);
  // 英文的直引号开合同形：个数是奇数就是不成对
  if (count(translation, '"') % 2 === 1) pairs.push('""');
  return pairs;
}

/** 译法里写了多个候选（「月光石／月之石」「邪恶之门（Evil Gate）」）时拆开，出现其中一个即可 */
function translationVariants(translation: string): string[] {
  const inParentheses = [...translation.matchAll(PARENTHESIZED)].map((match) => match[1] ?? '');
  return [translation.replace(PARENTHESIZED, ''), ...inParentheses]
    .flatMap((part) => part.split(VARIANT_SEPARATORS))
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
}

const containsAny = (haystack: string, needles: readonly string[]): boolean => {
  const lower = haystack.toLowerCase();
  return needles.some((needle) => lower.includes(needle.toLowerCase()));
};

/** 一个角色可以接受的译法：主名、主名的各个部分（姓、名单独出现）、各个别名的译法 */
function acceptedCharacterTranslations(character: CharacterSetting, language: AppLocale) {
  const names = [character, ...(character.aliases ?? [])]
    .map((owner) => getNameTranslation(owner, language)?.translation ?? '')
    .filter((name) => name.length > 0);
  return names.flatMap((name) => [
    ...translationVariants(name),
    ...name.split(NAME_PART_SEPARATORS).filter((part) => part.length > 0),
  ]);
}

/** 原文里的这个写法该对应的译名：正好是某个别名时用别名的译法，否则用主名的 */
function expectedCharacterTranslation(
  character: CharacterSetting,
  matchedName: string,
  language: AppLocale,
): string {
  const alias = (character.aliases ?? []).find((entry) => entry.name.trim() === matchedName);
  return (
    (alias && getNameTranslation(alias, language)?.translation) ||
    getNameTranslation(character, language)?.translation ||
    ''
  );
}

/** 本段命中的术语、角色里，译名没有出现在译文里的 */
function missingNameIssues(
  submitted: SubmittedTranslation,
  terms: Terminology[],
  characters: CharacterSetting[],
  language: AppLocale,
): string[] {
  const issues: string[] = [];
  const reported = new Set<string>();
  const report = (kind: 'term' | 'name', name: string, expected: string): void => {
    if (reported.has(name)) return;
    reported.add(name);
    issues.push(
      `${kind} 「${name}」 is in the source but its translation 「${expected}」 is not in the translation.`,
    );
  };
  for (const match of matchTermsInText(submitted.original, terms)) {
    const expected = getNameTranslation(match.item, language)?.translation ?? '';
    if (expected && !containsAny(submitted.translation, translationVariants(expected))) {
      report('term', match.matchedName, expected);
    }
  }
  // 同一个写法可能对应多个角色（同姓、相同的称呼）：任何一个的译法出现即可
  const candidatesByName = new Map<string, CharacterSetting[]>();
  for (const match of matchCharactersInText(submitted.original, characters)) {
    candidatesByName.set(match.matchedName, [
      ...(candidatesByName.get(match.matchedName) ?? []),
      match.item,
    ]);
  }
  for (const [matchedName, candidates] of candidatesByName) {
    const accepted = candidates.flatMap((candidate) =>
      acceptedCharacterTranslations(candidate, language),
    );
    // 都还没有译名：没有可比对的
    if (accepted.length === 0 || containsAny(submitted.translation, accepted)) continue;
    const expected = candidates
      .map((candidate) => expectedCharacterTranslation(candidate, matchedName, language))
      .find((name) => name.length > 0);
    if (expected) report('name', matchedName, expected);
  }
  return issues;
}

function reviewOne(
  submitted: SubmittedTranslation,
  options: ReviewOptions,
  dominant: 'corner' | 'curly',
  terms: Terminology[],
  characters: CharacterSetting[],
): string[] {
  const { original, translation } = submitted;
  const { language } = options;
  const issues: string[] = [];
  const symbols = missingSymbols(original, translation, language);
  if (symbols.length > 0) {
    issues.push(`source symbol(s) missing in translation: ${symbols.join(' ')}.`);
  }
  const quotes = options.quotesEnforced
    ? null
    : quoteIssue(original, translation, language, dominant);
  if (quotes) issues.push(quotes);
  issues.push(...addedPunctuationIssues(original, translation, language));
  for (const pair of unbalancedPairs(original, translation)) {
    issues.push(`unbalanced ${pair} in the translation.`);
  }
  const kana = translation.match(KANA_RUN)?.[0];
  if (kana) issues.push(`kana left in the translation: ${Array.from(kana).slice(0, 12).join('')}.`);
  issues.push(...missingNameIssues(submitted, terms, characters, language));
  return issues;
}

/**
 * 校验一次提交的译文，返回给 Agent 的提示（英文，与工具的其他警告一致）。
 * 每段一行，列出该段的全部问题；超过 MAX_REVIEW_HINTS 段时其余只报数量。
 */
export function reviewSubmittedTranslations(
  batch: readonly SubmittedTranslation[],
  options: ReviewOptions,
): string[] {
  if (batch.length === 0) return [];
  // 全书的术语、角色先按整批原文筛一遍，逐段只拿命中的去比
  const batchText = batch.map((item) => item.original).join('\n');
  const terms = findUniqueTermsInText(batchText, [...options.terms]);
  const characters = findUniqueCharactersInText(batchText, [...options.characters]);
  const dominant = dominantQuoteStyle(options.referenceParagraphs, options.language);

  const hints: string[] = [];
  let omitted = 0;
  for (const submitted of batch) {
    // 原样照搬的段落（分隔线、纯符号行、本来就是目标语言）不检查
    if (submitted.translation.trim() === submitted.original.trim()) continue;
    const issues = reviewOne(submitted, options, dominant, terms, characters);
    if (issues.length === 0) continue;
    if (hints.length >= MAX_REVIEW_HINTS) omitted += 1;
    else hints.push(`Paragraph ${submitted.id}: ${issues.join(' ')}`);
  }
  if (omitted > 0) hints.push(`${omitted} more paragraph(s) have review hints (not listed).`);
  return hints;
}

/**
 * 本章里这次提交之外的已译段落少于这么多时，看引号写法再参照上一章：
 * 新章节的第一块还没有本章的译文可比。
 */
const QUOTE_REFERENCE_MIN_PARAGRAPHS = 20;

export interface ChapterSubmission {
  book: Pick<Novel, 'volumes' | 'terminologies' | 'characterSettings'>;
  /** 提交所在的章节；不知道时只做不需要参照的校验 */
  chapter: Chapter | undefined;
  /** 本章的全部段落（写入之前或之后的都可以：这次提交的段落不作为参照） */
  chapterParagraphs: readonly Paragraph[];
  batch: readonly SubmittedTranslation[];
  language: AppLocale;
  /** 见 ReviewOptions.quotesEnforced */
  quotesEnforced?: boolean;
}

/** 用来看这本书引号写法的已有译文：本章里这次提交之外的，不够时再带上上一章的 */
async function quoteReference(submission: ChapterSubmission): Promise<Paragraph[]> {
  const { book, chapter, batch, language } = submission;
  const submittedIds = new Set(batch.map((item) => item.id));
  const reference = submission.chapterParagraphs.filter(
    (paragraph) =>
      !submittedIds.has(paragraph.id) &&
      selectedTranslationText(paragraph, language).trim().length > 0,
  );
  if (!chapter || reference.length >= QUOTE_REFERENCE_MIN_PARAGRAPHS) return reference;
  const previous = listChaptersBefore(book, chapter.id).at(-1);
  if (!previous) return reference;
  return [
    ...reference,
    ...(previous.content ?? (await ChapterContentService.loadChapterContent(previous.id)) ?? []),
  ];
}

/**
 * 对一次提交做机械校验，参照的译文与术语、角色都从书里取。
 * 站内的 add_translation_batch 与外部 Agent 的 submit_translations 调用的是这同一个函数。
 * 只是提醒：校验出错时返回空列表，不能让已经通过的提交看起来失败。
 */
export async function reviewChapterSubmission(submission: ChapterSubmission): Promise<string[]> {
  const { book, batch, language } = submission;
  try {
    return reviewSubmittedTranslations(batch, {
      referenceParagraphs: submission.quotesEnforced ? [] : await quoteReference(submission),
      language,
      terms: book.terminologies ?? [],
      characters: book.characterSettings ?? [],
      ...(submission.quotesEnforced ? { quotesEnforced: true } : {}),
    });
  } catch (error) {
    console.warn('[translation-checks] 提交后的机械校验失败', error);
    return [];
  }
}
