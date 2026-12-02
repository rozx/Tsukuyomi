import { getLibraryBook, loadChapterParagraphs, loadStoredBook } from '../library/book-access';
import type { AppLocale } from 'src/models/locale';
import type { Chapter, CharacterSetting, Novel, Paragraph, Terminology } from 'src/models/novel';
import { getLanguageTranslation, getNameTranslation } from 'src/services/localization/selection';
import { titleOriginal } from 'src/services/localization/title-edit';
import {
  findNearCharactersInText,
  findNearTermsInText,
  findUniqueCharactersInText,
  findUniqueTermsInText,
  matchCharactersInText,
  type NearNameMatch,
} from 'src/utils/text-matcher';
import { listBookChapters } from 'src/utils/book-chapters';
import { isEmptyOrSymbolOnly } from 'src/utils/text-utils';

/**
 * 翻译一段文字时需要的上下文：命中的术语与角色、写法接近的「可能相关」条目，
 * 以及与上一章的衔接。站内翻译任务与外部 Agent（MCP）的翻译块共用这一份。
 */

/** 新章节对齐标题格式时，带上之前多少章的标题 */
const RECENT_TITLE_COUNT = 5;
/** 本章标题不是最近几章的那种形式时，最多带上之前多少条同类标题 */
const SIMILAR_TITLE_COUNT = 2;

export interface ChunkEntities {
  /** 原文里确切出现的术语 */
  terms: Terminology[];
  /** 原文里确切出现的角色（含姓、名单独出现与别名） */
  characters: CharacterSetting[];
  /** 写法接近但不完全相同的术语：可能是原文的错字或异写 */
  nearTerms: NearNameMatch<Terminology>[];
  /** 写法接近但不完全相同的角色 */
  nearCharacters: NearNameMatch<CharacterSetting>[];
  /**
   * 只靠与别的角色共用的写法（同姓、相同的称呼）命中的角色：角色 ID → 命中的写法。
   * 原文说的可能是共用这个写法的另一个人，由使用方决定怎么呈现。
   */
  sharedNameOnly: Map<string, string[]>;
}

/**
 * 找出只靠共用写法命中的角色。一个写法对应多个角色时（「ルクスリア」是一家人的姓、
 * 「王女」是两个人的别名），精确匹配会把他们全部带出；其中没有任何「只属于自己」的写法
 * 出现在原文里的角色，在场与否并不确定。
 */
function findSharedNameOnlyCharacters(
  text: string,
  characters: CharacterSetting[],
): Map<string, string[]> {
  const idsByName = new Map<string, Set<string>>();
  const namesById = new Map<string, Set<string>>();
  for (const match of matchCharactersInText(text, characters)) {
    const ids = idsByName.get(match.matchedName) ?? new Set<string>();
    idsByName.set(match.matchedName, ids.add(match.item.id));
    const names = namesById.get(match.item.id) ?? new Set<string>();
    namesById.set(match.item.id, names.add(match.matchedName));
  }
  const shared = new Map<string, string[]>();
  for (const [id, names] of namesById) {
    if ([...names].every((name) => (idsByName.get(name)?.size ?? 0) > 1)) {
      shared.set(id, [...names]);
    }
  }
  return shared;
}

/** 找出一段原文涉及的术语与角色：确切命中的，以及写法接近的「可能相关」条目 */
export function collectChunkEntities(
  book: Pick<Novel, 'terminologies' | 'characterSettings'>,
  chunkText: string,
): ChunkEntities {
  const allTerms = book.terminologies ?? [];
  const allCharacters = book.characterSettings ?? [];
  return {
    terms: findUniqueTermsInText(chunkText, allTerms),
    characters: findUniqueCharactersInText(chunkText, allCharacters),
    nearTerms: findNearTermsInText(chunkText, allTerms, allCharacters),
    nearCharacters: findNearCharactersInText(chunkText, allCharacters, allTerms),
    sharedNameOnly: findSharedNameOnlyCharacters(chunkText, allCharacters),
  };
}

/**
 * 按书籍 ID 找出一段文字里确切出现的术语与角色（术语翻译等只有一小段文字的任务用，
 * 不找写法接近的条目）。书取书库里的，书库里没有时从存储读；书不存在时为 null。
 */
export async function findBookEntitiesInText(
  bookId: string,
  text: string,
): Promise<Pick<ChunkEntities, 'terms' | 'characters'> | null> {
  const book = getLibraryBook(bookId) ?? (await loadStoredBook(bookId, false));
  if (!book) return null;
  return {
    terms: findUniqueTermsInText(text, book.terminologies ?? []),
    characters: findUniqueCharactersInText(text, book.characterSettings ?? []),
  };
}

/** 作为衔接的一段已译文字 */
export interface ContinuityParagraph {
  /** 段落在章节里的序号 */
  index: number;
  id: string;
  original: string;
  translation: string;
}

/**
 * 取某个位置之前、最靠近它的若干已译段落（按阅读顺序）。
 * 空段落和只有符号的段落（分隔线等）不算正文，不占名额；没有译文的段落跳过。
 */
export function collectTranslatedBefore(
  paragraphs: readonly Paragraph[],
  beforeIndex: number,
  count: number,
  language: AppLocale,
): ContinuityParagraph[] {
  const collected: ContinuityParagraph[] = [];
  for (let i = beforeIndex - 1; i >= 0 && collected.length < count; i--) {
    const paragraph = paragraphs[i]!;
    if (isEmptyOrSymbolOnly(paragraph.text)) continue;
    const translation = getLanguageTranslation(paragraph, language)?.translation ?? '';
    if (!translation.trim()) continue;
    collected.unshift({ index: i, id: paragraph.id, original: paragraph.text, translation });
  }
  return collected;
}

export interface ChapterTitleRef {
  chapter: Chapter;
  original: string;
  /** 目标语言下的标题译名；没有时为空字符串 */
  translation: string;
}

function describeChapterTitle(chapter: Chapter, language: AppLocale): ChapterTitleRef {
  return {
    chapter,
    original: titleOriginal(chapter.title),
    translation:
      typeof chapter.title === 'object'
        ? (getNameTranslation(chapter.title, language)?.translation ?? '')
        : '',
  };
}

/** 按卷章顺序排在指定章节之前的全部章节 */
export function listChaptersBefore(book: Pick<Novel, 'volumes'>, chapterId: string): Chapter[] {
  const all = listBookChapters(book);
  const index = all.findIndex((chapter) => chapter.id === chapterId);
  return index > 0 ? all.slice(0, index) : [];
}

/**
 * 之前最近几章里已有译名的标题，供新章节对齐标题格式（数字全半角、「话」的写法等）。
 * @param count 带上多少条；外部 Agent 的翻译块有响应大小的预算，只带 3 条
 */
export function collectRecentChapterTitles(
  previous: readonly Chapter[],
  language: AppLocale,
  count: number = RECENT_TITLE_COUNT,
): ChapterTitleRef[] {
  return previous
    .map((chapter) => describeChapterTitle(chapter, language))
    .filter((title) => title.translation.length > 0)
    .slice(-count);
}

const TITLE_LEADING_BRACKETS = /^[\s\p{Ps}\p{Pi}]+/u;
const TITLE_LEADING_WORD = /^[\p{L}\p{N}]+/u;
const TITLE_NUMERALS = /[0-9０-９〇零一二三四五六七八九十百千万]+/g;

/**
 * 标题属于哪一种形式：取开头的那个词（到空白或标点为止，开头的括号不算），编号换成 #。
 * 「第45話 旅立ち」与「第四十六話 再会」都是「第#話」，「間章 玉座にて」是「間章」，
 * 「【幕間２】夜会」是「幕間#」。开头不是文字时返回空字符串。
 */
function chapterTitleKind(title: string): string {
  const word = title.replace(TITLE_LEADING_BRACKETS, '').match(TITLE_LEADING_WORD)?.[0] ?? '';
  return word.replace(TITLE_NUMERALS, '#');
}

/**
 * 本章标题的形式在最近几章里没有出现过时（间章、番外、幕间、序章、尾声等），
 * 从更早的章节里找同一形式、已有译名的标题（由近及远取几条，按阅读顺序返回），
 * 省得为了看「間章」上次怎么排版再去读整本目录。最近几章里已有同类标题时返回空。
 * @param recent 已经带上的最近几章标题（collectRecentChapterTitles 的结果）
 */
export function collectSimilarChapterTitles(
  previous: readonly Chapter[],
  currentTitle: string,
  recent: readonly ChapterTitleRef[],
  language: AppLocale,
): ChapterTitleRef[] {
  const kind = chapterTitleKind(currentTitle);
  if (!kind || recent.some((title) => chapterTitleKind(title.original) === kind)) return [];
  const similar: ChapterTitleRef[] = [];
  for (let i = previous.length - 1; i >= 0 && similar.length < SIMILAR_TITLE_COUNT; i--) {
    const title = describeChapterTitle(previous[i]!, language);
    if (title.translation && chapterTitleKind(title.original) === kind) similar.unshift(title);
  }
  return similar;
}

export interface TitleReferences {
  /** 最近几章的已译标题 */
  recent: ChapterTitleRef[];
  /** 本章标题是最近几章里没有的形式时，之前同一形式的已译标题；否则为空 */
  similar: ChapterTitleRef[];
}

/**
 * 新章节对齐标题格式用的参考，站内翻译与外部 Agent 的翻译块取的是这同一份。
 * @param recentCount 最近的标题带多少条（见 collectRecentChapterTitles）
 */
export function collectTitleReferences(
  book: Pick<Novel, 'volumes'>,
  chapter: Chapter,
  language: AppLocale,
  recentCount?: number,
): TitleReferences {
  const previous = listChaptersBefore(book, chapter.id);
  const recent = collectRecentChapterTitles(previous, language, recentCount);
  return {
    recent,
    similar: collectSimilarChapterTitles(previous, titleOriginal(chapter.title), recent, language),
  };
}

export interface PreviousChapterTail {
  title: ChapterTitleRef;
  paragraphs: ContinuityParagraph[];
}

/**
 * 上一章末尾的已译段落：让语气、标点习惯与章末固定用语能延续到新的一章。
 * 上一章不存在或没有译文时返回 null。
 */
export async function collectPreviousChapterTail(
  previous: Chapter | undefined,
  count: number,
  language: AppLocale,
): Promise<PreviousChapterTail | null> {
  if (!previous || count <= 0) return null;
  const paragraphs = await loadChapterParagraphs(previous);
  const tail = collectTranslatedBefore(paragraphs, paragraphs.length, count, language);
  if (tail.length === 0) return null;
  return { title: describeChapterTitle(previous, language), paragraphs: tail };
}
