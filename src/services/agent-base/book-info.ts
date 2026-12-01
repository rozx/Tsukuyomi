import type { AppLocale } from 'src/models/locale';
import type { Chapter, Novel, Volume } from 'src/models/novel';
import { getNameTranslation } from 'src/services/localization/selection';
import { titleOriginal, type TitleEdit } from 'src/services/localization/title-edit';
import { useBooksStore } from 'src/stores/books';

/**
 * 基底 · 书籍信息与标题：卷章标题的呈现、书籍信息（作者、简介、标签、别名）的规范化与写入、
 * 章节标题的修改。站内工具（get_book_info、list_chapters、update_book_info、
 * update_chapter_title 等）与外部 Agent（MCP）的工具（get_book、update_book、
 * update_chapter_title）都走这里；两边只在参数写法、各自的校验与结果格式上不同。
 */

export interface TitleParts {
  original: string;
  /** 目标语言的译文；没有时为空字符串 */
  translation: string;
}

/** 卷或章节的标题：原文与目标语言的译文。旧数据里的字符串标题只有原文 */
export function formatTitle(
  title: Volume['title'] | Chapter['title'],
  language: AppLocale,
): TitleParts {
  if (typeof title === 'string') return { original: title, translation: '' };
  return {
    original: title.original || '',
    translation: getNameTranslation(title, language)?.translation ?? '',
  };
}

/** 各卷章节数之和 */
export function countChaptersInVolumes(volumes: readonly Volume[] | undefined): number {
  return (volumes ?? []).reduce((sum, volume) => sum + (volume.chapters?.length ?? 0), 0);
}

/** 文字列表（标签、别名）：去掉首尾空白、空项、重复项与不是文字的项；不是数组时为空 */
export function normalizeTextList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const items = value
    .filter((item): item is string => typeof item === 'string')
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
  return [...new Set(items)];
}

/** 可以修改的书籍信息字段，按固定顺序 */
const BOOK_INFO_FIELDS = ['author', 'description', 'tags', 'alternateTitles'] as const;
export type BookInfoField = (typeof BOOK_INFO_FIELDS)[number];

/** 调用方给出的修改：类型不对的字段当作没有给出 */
export type BookInfoInput = Partial<Record<BookInfoField, unknown>>;

/** 书上这些字段的值（没有值的字段不出现） */
export interface BookInfoSnapshot {
  author?: string;
  description?: string;
  tags?: string[];
  alternateTitles?: string[];
}

export interface BookInfoPlan {
  /** 实际要改的字段，按作者、简介、标签、别名的顺序 */
  fields: BookInfoField[];
  /** 传给书库的修改；值为 undefined 表示清除该字段 */
  updates: Partial<Pick<Novel, BookInfoField>>;
}

/**
 * 算出一次书籍信息修改，不写入。只包含给出的字段：文字去掉首尾空白，列表去掉空项与重复项；
 * 空字符串或空数组表示清除该字段。
 */
export function planBookInfoUpdate(input: BookInfoInput): BookInfoPlan {
  const fields: BookInfoField[] = [];
  const updates: BookInfoPlan['updates'] = {};
  for (const field of BOOK_INFO_FIELDS) {
    const value = input[field];
    if (field === 'author' || field === 'description') {
      if (typeof value !== 'string') continue;
      updates[field] = value.trim() || undefined;
    } else {
      if (!Array.isArray(value)) continue;
      const items = normalizeTextList(value);
      updates[field] = items.length > 0 ? items : undefined;
    }
    fields.push(field);
  }
  return { fields, updates };
}

/** 书上作者、简介、标签、别名当前的值；数组是副本 */
function snapshotBookInfo(book: Pick<Novel, BookInfoField>): BookInfoSnapshot {
  const snapshot: BookInfoSnapshot = {};
  if (book.author !== undefined) snapshot.author = book.author;
  if (book.description !== undefined) snapshot.description = book.description;
  if (book.tags !== undefined) snapshot.tags = [...book.tags];
  if (book.alternateTitles !== undefined) snapshot.alternateTitles = [...book.alternateTitles];
  return snapshot;
}

export interface BookInfoSaveResult {
  /** 改之前这四个字段的值（供撤销与对比） */
  previous: BookInfoSnapshot;
  /** 更新后的书 */
  book: Novel;
}

/** 写入算好的书籍信息修改（planBookInfoUpdate 的结果）；没有要改的字段时不写入 */
export async function saveBookInfo(book: Novel, plan: BookInfoPlan): Promise<BookInfoSaveResult> {
  const previous = snapshotBookInfo(book);
  const booksStore = useBooksStore();
  if (plan.fields.length > 0) await booksStore.updateBook(book.id, plan.updates);
  return { previous, book: booksStore.getBookById(book.id) ?? book };
}

export interface ChapterTitleChange {
  /** 新的原文标题；不给则不动原文 */
  original?: string;
  /** 新的译文标题；空字符串清除该语言的译文，不给则不动译文 */
  translation?: string;
}

export interface ChapterTitleUpdateOptions {
  /** 记在译文上的模型；不给时保留原有记录 */
  aiModelId?: string;
  /** 给出时，书的目标语言已经不是它就拒绝写入 */
  expectedBookLanguage?: AppLocale;
  /** 改完后让这一章的正文留在书库里（正在读写这一章正文的流程用） */
  keepChapterLoaded?: boolean;
}

export interface ChapterTitleUpdateResult {
  previous: TitleParts;
  current: TitleParts;
  /** 改完之后书库里的章节 */
  chapter: Chapter;
}

/**
 * 修改章节标题：译文写进 language 对应的语言，可同时改原文。原文与译文都去掉首尾空白。
 * 两者都没给时不写入。
 */
export async function updateChapterTitle(
  bookId: string,
  chapter: Chapter,
  language: AppLocale,
  change: ChapterTitleChange,
  options: ChapterTitleUpdateOptions = {},
): Promise<ChapterTitleUpdateResult> {
  const previous = formatTitle(chapter.title, language);
  if (change.original === undefined && change.translation === undefined) {
    return { previous, current: previous, chapter };
  }
  const booksStore = useBooksStore();
  const edit: TitleEdit = {
    kind: 'chapter',
    id: chapter.id,
    expectedOriginal: titleOriginal(chapter.title),
    ...(change.original !== undefined ? { original: change.original.trim() } : {}),
    ...(change.translation !== undefined ? { translation: change.translation.trim() } : {}),
    ...(options.aiModelId ? { aiModelId: options.aiModelId } : {}),
  };
  if (options.expectedBookLanguage) {
    await booksStore.editTitle(bookId, language, edit, options.expectedBookLanguage);
  } else {
    await booksStore.editTitle(bookId, language, edit);
  }
  if (options.keepChapterLoaded) await booksStore.refreshBookFromStorage(bookId, chapter.id);
  const updated =
    booksStore
      .getBookById(bookId)
      ?.volumes?.flatMap((volume) => volume.chapters ?? [])
      .find((item) => item.id === chapter.id) ?? chapter;
  return { previous, current: formatTitle(updated.title, language), chapter: updated };
}
