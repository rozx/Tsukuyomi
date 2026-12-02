import type { AppLocale } from 'src/models/locale';
import type { Chapter, Novel, Paragraph } from 'src/models/novel';
import { ChapterContentService } from 'src/services/chapter-content-service';
import { ChapterService } from 'src/services/chapter-service';
import { getLanguageTranslation, getNameTranslation } from 'src/services/localization/selection';
import { loadStoredBook } from '../library/book-access';

/**
 * 基底 · 站内翻译 / 润色 / 校对任务推进时要读的数据：提交一批译文前取出要对照的段落
 * （add_translation_batch）、翻译任务进入复核前的完整性检查（update_task_status），
 * 以及任务执行器自己要读的正文（任务从章节的哪里开始、存储里哪些段落已经有译文）。
 * 任务状态机本身与批次大小属于站内任务通道，留在工具里；这里只读书、章节与正文并给出结论。
 */

// ---- 提交译文前取出要对照的段落 ----

/** 确保章节的 content 字段已加载（按需从存储读取并回填） */
async function ensureChapterContentLoaded(chapter: Chapter): Promise<void> {
  if (chapter.content === undefined) {
    const content = await ChapterContentService.loadChapterContent(chapter.id);
    chapter.content = content || [];
    chapter.contentLoaded = true;
  }
}

/** 遍历全书，逐章读取正文直到找齐要的段落 */
async function collectParagraphsAcrossBook(
  book: Novel,
  wantedIds: ReadonlySet<string>,
): Promise<Paragraph[]> {
  const foundIds = new Set<string>();
  const paragraphs: Paragraph[] = [];
  for (const volume of book.volumes ?? []) {
    if (foundIds.size === wantedIds.size) break;
    for (const chapter of volume.chapters || []) {
      if (!chapter || foundIds.size === wantedIds.size) continue;
      await ensureChapterContentLoaded(chapter);
      for (const paragraph of chapter.content ?? []) {
        if (wantedIds.has(paragraph.id)) {
          paragraphs.push(paragraph);
          foundIds.add(paragraph.id);
        }
      }
    }
  }
  return paragraphs;
}

export interface SubmissionParagraphs {
  /** 读到的书；书不存在时没有 */
  book?: Novel;
  paragraphs: Paragraph[];
  /** 书或章节取不到 */
  issue?: 'BOOK_NOT_FOUND' | 'BOOK_NO_VOLUMES' | 'CHAPTER_NOT_FOUND';
  /** 没有章节 ID、遍历全书找段落时：全书的章节数（这条路径较慢，供调用方提示） */
  scannedChapterCount?: number;
}

/**
 * 取出一批译文要对照的段落：有章节 ID 时是该章的全部段落（避免加载所有章节），
 * 否则遍历全书找 wantedIds 里的段落。
 */
export async function loadSubmissionParagraphs(params: {
  bookId: string;
  chapterId: string | undefined;
  /** 没有章节 ID 时要找的段落 */
  wantedIds: ReadonlySet<string>;
}): Promise<SubmissionParagraphs> {
  const { bookId, chapterId, wantedIds } = params;
  const book = (await loadStoredBook(bookId)) ?? undefined;
  if (!book) return { paragraphs: [], issue: 'BOOK_NOT_FOUND' };
  if (!book.volumes) return { book, paragraphs: [], issue: 'BOOK_NO_VOLUMES' };
  if (!chapterId) {
    const scannedChapterCount = book.volumes.reduce(
      (count, volume) => count + (volume.chapters?.length || 0),
      0,
    );
    const paragraphs = await collectParagraphsAcrossBook(book, wantedIds);
    return { book, paragraphs, scannedChapterCount };
  }
  const found = ChapterService.findChapterById(book, chapterId);
  if (!found) return { book, paragraphs: [], issue: 'CHAPTER_NOT_FOUND' };
  await ensureChapterContentLoaded(found.chapter);
  return { book, paragraphs: found.chapter.content ?? [] };
}

// ---- 翻译任务进入复核前的完整性检查 ----

export type ReviewBlocker =
  /** 章节标题还没有译文 */
  | { reason: 'TITLE_UNTRANSLATED' }
  /** 本块里有非空段落还没提交译文 */
  | { reason: 'CHUNK_PARAGRAPHS_MISSING'; ids: string[] }
  /** 章节还没有正文记录，按段落 ID 判断：本块里有段落没提交 */
  | { reason: 'CHUNK_PARAGRAPHS_UNSUBMITTED'; ids: string[] }
  /** 存储里本块（chunk）或整章（chapter）有非空段落没有译文 */
  | { reason: 'PARAGRAPHS_UNTRANSLATED'; scope: 'chunk' | 'chapter'; ids: string[] };

export interface ReviewChunk {
  paragraphIds: string[];
  allowedParagraphIds: Set<string>;
}

/** 章节标题是否已有译文（标题原文为空时算已处理） */
function hasTitleTranslation(chapter: Pick<Chapter, 'title'>, language: AppLocale): boolean {
  const title = chapter.title;
  if (typeof title === 'string') return !title.trim();
  if (!title) return false;
  if (typeof title.original === 'string' && !title.original.trim()) return true;
  return !!getNameTranslation(title, language);
}

/**
 * 用本次任务已提交的译文检查本块（最准确，不受保存时机影响）。
 * 没有分块信息时无法判断，交给存储里的译文去检查。
 */
async function checkAgainstSubmitted(
  chapterId: string,
  submitted: ReadonlyMap<string, string>,
  chunk: ReviewChunk | undefined,
): Promise<ReviewBlocker | null> {
  const idsToCheck = chunk ? chunk.paragraphIds : [];
  if (idsToCheck.length === 0) return null;

  // 空段落不需要翻译，要靠段落原文区分空与非空
  const content = await ChapterContentService.loadChapterContent(chapterId);
  if (content) {
    const textById = new Map(content.map((paragraph) => [paragraph.id, paragraph.text]));
    const missing = idsToCheck.filter((id) => {
      const text = textById.get(id);
      return !!text && text.trim().length > 0 && !submitted.has(id);
    });
    return missing.length > 0 ? { reason: 'CHUNK_PARAGRAPHS_MISSING', ids: missing } : null;
  }

  // 存储里还没有这一章的正文记录（可能是新章节首次翻译）：没有原文就分不出空段落，
  // 保守地要求本块每个段落都已提交
  console.warn(
    `[task-progress] ⚠️ 复核检查：章节 ${chapterId} 在存储中无内容记录，` +
      `无法通过段落文本判断空段落，改用段落数量保守估算`,
  );
  const unsubmitted = idsToCheck.filter((id) => !submitted.has(id));
  return unsubmitted.length > 0
    ? { reason: 'CHUNK_PARAGRAPHS_UNSUBMITTED', ids: unsubmitted }
    : null;
}

/** 用存储里的译文检查：分块只看本块的段落，否则看整章 */
async function checkAgainstStored(
  chapterId: string,
  language: AppLocale,
  chunk: Pick<ReviewChunk, 'allowedParagraphIds'> | undefined,
): Promise<ReviewBlocker | null> {
  const stored = await ChapterContentService.loadChapterContent(chapterId);
  const content =
    stored && chunk
      ? stored.filter((paragraph) => chunk.allowedParagraphIds.has(paragraph.id))
      : stored;
  if (!content || content.length === 0) return null;

  const untranslated = content.filter(
    (paragraph) =>
      paragraph.text &&
      paragraph.text.trim().length > 0 &&
      !getLanguageTranslation(paragraph, language),
  );
  if (untranslated.length === 0) return null;
  return {
    reason: 'PARAGRAPHS_UNTRANSLATED',
    scope: chunk ? 'chunk' : 'chapter',
    ids: untranslated.map((paragraph) => paragraph.id),
  };
}

/**
 * 翻译任务进入复核前的完整性检查：首块要求章节标题已有译文，本块（或整章）的非空段落
 * 都要有译文。通过时返回 null；书或章节取不到时不拦。
 */
export async function findTranslationReviewBlocker(params: {
  bookId: string;
  chapterId: string;
  language: AppLocale;
  /** 是否检查章节标题（标题只在首块处理） */
  checkTitle: boolean;
  /** 本次任务已提交的译文（段落 ID → 译文） */
  submitted?: ReadonlyMap<string, string> | undefined;
  /** 当前分块；全章任务没有 */
  chunk?: ReviewChunk | undefined;
}): Promise<ReviewBlocker | null> {
  const { bookId, chapterId, language, submitted, chunk } = params;
  const book = await loadStoredBook(bookId);
  if (!book) return null;
  const found = ChapterService.findChapterById(book, chapterId);
  if (!found) return null;

  if (params.checkTitle && !hasTitleTranslation(found.chapter, language)) {
    return { reason: 'TITLE_UNTRANSLATED' };
  }

  // 分块优先用本次已提交的译文；全章或没有提交记录时看存储里的译文
  if (submitted && submitted.size > 0) {
    const blocker = await checkAgainstSubmitted(chapterId, submitted, chunk);
    if (blocker) return blocker;
  }
  if (!submitted || !chunk) {
    return checkAgainstStored(chapterId, language, chunk);
  }
  return null;
}

// ---- 任务执行器读的正文 ----

/**
 * 存储里这一章第一个非空段落（有非空白文字的）的 ID，用来判断任务是不是从章节中间开始。
 * 章节没有正文记录或没有非空段落时为 undefined。
 */
export async function findFirstNonEmptyParagraphId(chapterId: string): Promise<string | undefined> {
  const content = await ChapterContentService.loadChapterContent(chapterId);
  return content?.find((paragraph) => !!paragraph?.text?.trim())?.id;
}

/**
 * 存储里这些段落在目标语言下现在选用的译文（段落 ID → 译文）；没有选用译文、不在这一章的
 * 段落不出现。任务记着的「还没提交」的段落用它对一遍：模型重交同样的译文会被当作重复拒收，
 * 任务这边没记上，但存储里其实已经有了。书、章节或正文取不到时为 null（无从判断）。
 */
export async function loadStoredTranslations(params: {
  bookId: string;
  chapterId: string;
  paragraphIds: readonly string[];
  language: AppLocale;
}): Promise<Map<string, string> | null> {
  const book = await loadStoredBook(params.bookId);
  if (!book) return null;
  const found = ChapterService.findChapterById(book, params.chapterId);
  if (!found) return null;
  const content =
    found.chapter.content || (await ChapterContentService.loadChapterContent(params.chapterId));
  if (!content) return null;

  const byId = new Map(content.map((paragraph) => [paragraph.id, paragraph]));
  const translations = new Map<string, string>();
  for (const id of params.paragraphIds) {
    const paragraph = byId.get(id);
    const selected = paragraph ? getLanguageTranslation(paragraph, params.language) : undefined;
    if (selected) translations.set(id, selected.translation);
  }
  return translations;
}
