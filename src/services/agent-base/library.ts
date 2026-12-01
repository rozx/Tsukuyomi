import { v4 } from 'uuid';
import { translateText } from 'src/i18n/translate';
import type { AppLocale } from 'src/models/locale';
import type { Chapter, Novel, Paragraph, Volume } from 'src/models/novel';
import { ChapterService } from 'src/services/chapter-service';
import {
  moveChapters,
  type MoveChaptersFailure,
  type MoveChaptersPlan,
  type MoveChaptersRequest,
} from 'src/services/library-structure/move-chapters';
import { titleOriginal } from 'src/services/localization/title-edit';
import { useBooksStore } from 'src/stores/books';
import { useSettingsStore } from 'src/stores/settings';
import { generateShortId } from 'src/utils/id-generator';
import { normalizeTextList } from './book-info';
import {
  collectBookProgress,
  countChaptersProgress,
  isUnfinishedChapter,
  type BookProgress,
  type ChapterProgressMap,
} from './chapter-progress';

/**
 * 基底 · 书库：列出与描述书籍、建书（可带章节）、往书里加章节、删书、移动章节，
 * 以及把正文转成段落、建卷这类写入书库前的准备。工具只解析参数、把这里的结果写成各自的响应。
 */

// 移动章节的参数定义与读取在站内与外部的同名工具里相同，实现在 library-structure/move-chapters；
// 工具经由基底取用
export {
  moveChaptersParameters,
  readMoveChaptersRequest,
} from 'src/services/library-structure/move-chapters';

/**
 * 把章节正文转成段落。与站内导入用同一个转换（ChapterService.convertContentToParagraphs）：
 * 每一行是一个段落，空行、行首缩进与行尾空白都原样保留。Windows 换行按一行处理。
 */
export function textToParagraphs(text: string): Paragraph[] {
  // 没有任何文字的正文不产生段落：章节保持「空」，之后从网址导入时才会去补正文
  if (!text.trim()) return [];
  return ChapterService.convertContentToParagraphs(text.replace(/\r\n?/g, '\n'));
}

/** 调用方已经分好段时逐条作为段落，同样不做修剪，空字符串即空行 */
export function linesToParagraphs(lines: readonly string[]): Paragraph[] {
  return textToParagraphs(lines.join('\n'));
}

/** 新的一卷；没有给标题时用界面语言的默认卷名 */
export function createEmptyVolume(title?: string, chapters: Chapter[] = []): Volume {
  const originalTitle =
    title && title.trim()
      ? title.trim()
      : translateText(useSettingsStore().uiLocale, 'aiImportErrors.defaultVolume');
  return {
    id: generateShortId(),
    title: {
      original: originalTitle,
      translation: { id: generateShortId(), translation: '', aiModelId: '' },
    },
    chapters,
  };
}

/** 来源网址只接受 http / https：界面会把它渲染成链接，导入时还会去请求它 */
export function isHttpUrl(url: string): boolean {
  try {
    const { protocol } = new URL(url);
    return protocol === 'http:' || protocol === 'https:';
  } catch {
    return false;
  }
}

/** 要加进书里的一章：正文给 paragraphs（已分好段）或 text（每行一段） */
export interface ChapterDraft {
  title: string;
  text?: string | undefined;
  paragraphs?: readonly string[] | undefined;
  /** 来源网址；没有时省略或给空字符串 */
  webUrl?: string | undefined;
}

type ChapterDraftProblem = 'INVALID_CHAPTERS' | 'INVALID_WEB_URL';

/** 逐章检查，先遇到哪一种问题就报哪一种；一章都没有也算不合格 */
function findChapterDraftProblem(drafts: readonly ChapterDraft[]): ChapterDraftProblem | null {
  if (drafts.length === 0) return 'INVALID_CHAPTERS';
  for (const draft of drafts) {
    if (!draft.title.trim()) return 'INVALID_CHAPTERS';
    if (!draft.paragraphs && draft.text === undefined) return 'INVALID_CHAPTERS';
    const webUrl = draft.webUrl?.trim();
    if (webUrl && !isHttpUrl(webUrl)) return 'INVALID_WEB_URL';
  }
  return null;
}

function buildChapter(draft: ChapterDraft, now: Date): Chapter {
  const webUrl = draft.webUrl?.trim();
  // 空字符串是空行，与站内导入一样保留
  const content =
    draft.paragraphs && draft.paragraphs.length > 0
      ? linesToParagraphs(draft.paragraphs)
      : textToParagraphs(draft.text ?? '');
  return {
    id: generateShortId(),
    title: {
      original: draft.title.trim(),
      translation: { id: generateShortId(), translation: '', aiModelId: '' },
    },
    ...(webUrl ? { webUrl } : {}),
    content,
    contentLoaded: true,
    createdAt: now,
    lastEdited: now,
  };
}

export interface NewBookInput {
  title: string;
  author?: string | undefined;
  description?: string | undefined;
  /** 标签；去掉空项、重复项与不是文字的项 */
  tags?: readonly unknown[] | undefined;
  targetLanguage: AppLocale;
  /** 来源网址；没有时省略或给空字符串 */
  webUrl?: string | undefined;
  /** 给出时建一卷并放进这些章节 */
  chapters?: readonly ChapterDraft[] | undefined;
  /** 那一卷的标题；没有时用默认卷名 */
  volumeTitle?: string | undefined;
}

export type CreateBookResult =
  | { ok: false; reason: 'TITLE_REQUIRED' | ChapterDraftProblem }
  | { ok: true; book: Novel };

/** 在书库里新建一本书，可同时带上第一卷的章节 */
export async function createBookWithChapters(input: NewBookInput): Promise<CreateBookResult> {
  const title = input.title.trim();
  if (!title) return { ok: false, reason: 'TITLE_REQUIRED' };
  const webUrl = input.webUrl?.trim() ?? '';
  if (webUrl && !isHttpUrl(webUrl)) return { ok: false, reason: 'INVALID_WEB_URL' };

  const now = new Date();
  const volumes: Volume[] = [];
  if (input.chapters !== undefined) {
    const problem = findChapterDraftProblem(input.chapters);
    if (problem) return { ok: false, reason: problem };
    volumes.push(
      createEmptyVolume(
        input.volumeTitle,
        input.chapters.map((draft) => buildChapter(draft, now)),
      ),
    );
  }

  const book: Novel = {
    id: v4(),
    title,
    author: input.author?.trim() || undefined,
    description: input.description?.trim() || undefined,
    tags: input.tags ? normalizeTextList(input.tags) : undefined,
    webUrl: webUrl ? [webUrl] : undefined,
    targetLanguage: input.targetLanguage,
    volumes,
    terminologies: [],
    characterSettings: [],
    createdAt: now,
    lastEdited: now,
  };
  await useBooksStore().addBook(book);
  return { ok: true, book };
}

export interface AddChaptersInput {
  chapters: readonly ChapterDraft[];
  /** 加到这一卷 */
  volumeId?: string | undefined;
  /** 没有给卷 ID 时按标题找卷，找不到就新建 */
  volumeTitle?: string | undefined;
}

export type AddChaptersResult =
  | { ok: false; reason: ChapterDraftProblem }
  | { ok: false; reason: 'VOLUME_NOT_FOUND'; volumeId: string }
  | { ok: true; volumeId: string; chapters: Chapter[] };

/**
 * 往书里加章节。卷的选取：给了卷 ID 就用它；否则按标题找，找不到新建；
 * 都没给时加到最后一卷，书里还没有卷就新建一卷。
 */
export async function addChaptersToBook(
  book: Novel,
  input: AddChaptersInput,
): Promise<AddChaptersResult> {
  const problem = findChapterDraftProblem(input.chapters);
  if (problem) return { ok: false, reason: problem };

  const now = new Date();
  const chapters = input.chapters.map((draft) => buildChapter(draft, now));
  const volumes: Volume[] = (book.volumes ?? []).map((vol) => ({
    ...vol,
    chapters: [...(vol.chapters ?? [])],
  }));

  let target: Volume | undefined;
  if (input.volumeId) {
    target = volumes.find((vol) => vol.id === input.volumeId);
    if (!target) return { ok: false, reason: 'VOLUME_NOT_FOUND', volumeId: input.volumeId };
  } else if (input.volumeTitle) {
    target = volumes.find((vol) => titleOriginal(vol.title) === input.volumeTitle);
  } else {
    target = volumes[volumes.length - 1];
  }
  if (!target) {
    target = createEmptyVolume(input.volumeTitle);
    volumes.push(target);
  }

  target.chapters = [...(target.chapters ?? []), ...chapters];
  await useBooksStore().updateBook(book.id, { volumes });
  return { ok: true, volumeId: target.id, chapters };
}

/** 从书库里删除一本书（连同章节）；带回被删的书名 */
export async function deleteBook(
  bookId: string,
): Promise<{ ok: false; reason: 'BOOK_NOT_FOUND' } | { ok: true; title: string }> {
  const booksStore = useBooksStore();
  const book = booksStore.getBookById(bookId);
  if (!book) return { ok: false, reason: 'BOOK_NOT_FOUND' };
  const { title } = book;
  await booksStore.deleteBook(bookId);
  return { ok: true, title };
}

/** 书库里的全部书 */
export function listLibraryBooks(): readonly Novel[] {
  return useBooksStore().books;
}

function lastEditedTime(book: Novel): number {
  const time = new Date(book.lastEdited).getTime();
  return Number.isFinite(time) ? time : 0;
}

export interface BookWithProgress {
  book: Novel;
  targetLanguage: AppLocale;
  progress: BookProgress;
}

/**
 * 最近编辑的若干本书各自的翻译进度（只读本地数据，不联网），最近编辑的在前。
 * 统计要读每一章的正文，所以只算前 limit 本；omittedCount 是没有列出的本数。
 */
export async function listRecentBooksWithProgress(
  limit: number,
  options: { latestCount: number },
): Promise<{ books: BookWithProgress[]; omittedCount: number }> {
  const all = listLibraryBooks();
  const recent = [...all].sort((a, b) => lastEditedTime(b) - lastEditedTime(a)).slice(0, limit);
  const books: BookWithProgress[] = [];
  for (const book of recent) {
    const targetLanguage = book.targetLanguage ?? 'zh-CN';
    books.push({
      book,
      targetLanguage,
      progress: await collectBookProgress(book, targetLanguage, options),
    });
  }
  return { books, omittedCount: all.length - books.length };
}

export interface BookOutlineOptions {
  /** 只列这一卷的章节 */
  volumeId?: string | undefined;
  /** 只取末尾若干章；0 表示不限 */
  recentCount: number;
  /** 最多列出多少章，从选中的章节开头数；0 表示不限 */
  limit: number;
  /** false 时一章也不列 */
  includeChapters: boolean;
  /** 是否带回各章的翻译进度 */
  includeStats: boolean;
  /** 从第一个没译完的章节开始列 */
  fromFirstUnfinished: boolean;
}

export type BookOutline =
  | { ok: false; reason: 'VOLUME_NOT_FOUND' }
  | {
      ok: true;
      volumes: readonly Volume[];
      /** 要列出的章节，按卷章顺序 */
      listedChapterIds: Set<string>;
      /** 是否因 limit 截断 */
      truncated: boolean;
      /** 全书各章的进度；不要进度时为 null */
      progress: ChapterProgressMap | null;
    };

/**
 * 一本书的目录：决定列出哪些章节（可限定某一卷、从第一个没译完的章节开始、只取末尾若干章、
 * 只取开头若干章，或完全不列），并按需统计各章的翻译进度。
 */
export async function describeBookOutline(
  book: Pick<Novel, 'volumes'>,
  language: AppLocale,
  options: BookOutlineOptions,
): Promise<BookOutline> {
  const volumes = book.volumes ?? [];
  const { volumeId } = options;
  if (volumeId && !volumes.some((vol) => vol.id === volumeId)) {
    return { ok: false, reason: 'VOLUME_NOT_FOUND' };
  }
  // 进度统计要读正文：分批读取，长篇不必一章一章单独读。
  // 各卷的进度按整卷统计，所以即使只列出部分章节也要读全书；
  // 从第一个没译完的章节开始列时，定位本身也要用到进度
  const progress =
    options.includeStats || options.fromFirstUnfinished
      ? await countChaptersProgress(
          volumes.flatMap((vol) => vol.chapters ?? []),
          language,
        )
      : null;

  let ids: string[] = [];
  if (options.includeChapters) {
    ids = volumes
      .filter((vol) => !volumeId || vol.id === volumeId)
      .flatMap((vol) => (vol.chapters ?? []).map((ch) => ch.id));
    if (options.fromFirstUnfinished && progress) {
      const start = ids.findIndex((id) => isUnfinishedChapter(progress.get(id)));
      ids = start >= 0 ? ids.slice(start) : [];
    }
    if (options.recentCount > 0) ids = ids.slice(-options.recentCount);
  }
  const truncated = options.limit > 0 && ids.length > options.limit;
  return {
    ok: true,
    volumes,
    listedChapterIds: new Set(truncated ? ids.slice(0, options.limit) : ids),
    truncated,
    progress: options.includeStats ? progress : null,
  };
}

export type MoveChaptersInBookResult =
  | MoveChaptersFailure
  /** book 是移动之后书库里的这本书 */
  | (Pick<MoveChaptersPlan, 'ok' | 'targetVolumeId' | 'createdVolume' | 'moved' | 'unchanged'> & {
      book: Novel;
    });

/** 移动章节（调整卷内顺序，或移到另一卷、新建的卷），带回各章的新位置与移动之后的书 */
export async function moveChaptersInBook(
  book: Novel,
  request: MoveChaptersRequest,
): Promise<MoveChaptersInBookResult> {
  const result = await moveChapters(book.id, request);
  if (!result.ok) return result;
  return {
    ok: true,
    targetVolumeId: result.targetVolumeId,
    createdVolume: result.createdVolume,
    moved: result.moved,
    unchanged: result.unchanged,
    book: useBooksStore().getBookById(book.id) ?? book,
  };
}
