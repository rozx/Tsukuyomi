import type { AppLocale } from 'src/models/locale';
import type { Novel, Paragraph, Translation } from 'src/models/novel';
import { BookService } from 'src/services/book-service';
import { ChapterContentService } from 'src/services/chapter-content-service';
import { ChapterService } from 'src/services/chapter-service';
import type {
  ChapterTranslationEditGroup,
  ParagraphTranslationEdit,
} from 'src/services/localization/paragraph-edit';
import { getLanguageTranslation } from 'src/services/localization/selection';
import { useAIModelsStore } from 'src/stores/ai-models';
import { UniqueIdGenerator } from 'src/utils/id-generator';
import { isEmptyParagraph } from 'src/utils/text-utils';
import { useBooksStore } from 'src/stores/books';
import {
  findChapterInBook,
  getLibraryBook,
  loadChapterParagraphs,
  loadStoredBook,
} from '../library/book-access';
import { locateParagraph } from '../chapters/paragraphs';
import { saveParagraphTranslations } from './translation-write';

/**
 * 基底 · 段落的译文版本：列出、数出一个段落在目标语言下的各个版本，追加、改写、选用、删除其中一个，
 * 以及撤销时把版本恢复原样。站内工具（get_chapter_info、get_paragraph_info、get_translation_history、
 * add_translation、update_translation、select_translation、remove_translation）、聊天里的
 * 撤销与界面上的译文编辑、选用和撤销经由这里；这里只给数据与原因代码，说明文字由调用方自己写。
 */

/** 段落在目标语言下的各个版本，按保存的先后；旧数据里没有标语言的版本算简体中文 */
function versionsInLanguage(paragraph: Paragraph, language: AppLocale): Translation[] {
  return (paragraph.translations ?? []).filter((value) => (value.language ?? 'zh-CN') === language);
}

/** 段落在目标语言下有几个版本 */
export function countTranslationVersions(paragraph: Paragraph, language: AppLocale): number {
  return versionsInLanguage(paragraph, language).length;
}

export interface TranslationVersion {
  translation: Translation;
  /** 记在这个版本上的模型的名称；模型已不存在时为 undefined */
  modelName: string | undefined;
  /** 是不是目标语言下当前选用的版本 */
  isSelected: boolean;
}

/** 列出段落在目标语言下的各个版本 */
export function listTranslationVersions(
  paragraph: Paragraph,
  language: AppLocale,
): TranslationVersion[] {
  const aiModelsStore = useAIModelsStore();
  return versionsInLanguage(paragraph, language).map((translation) => ({
    translation,
    modelName: aiModelsStore.getModelById(translation.aiModelId)?.name || undefined,
    isSelected: translation.id === getLanguageTranslation(paragraph, language)?.id,
  }));
}

export type TranslationVersionFailureCode =
  | 'BOOK_NOT_FOUND'
  | 'PARAGRAPH_NOT_FOUND'
  /** 空段落不需要译文 */
  | 'PARAGRAPH_EMPTY'
  /** 这一段还没有任何版本 */
  | 'TRANSLATION_HISTORY_EMPTY'
  | 'TRANSLATION_NOT_FOUND'
  /** 这个版本属于另一种语言 */
  | 'TRANSLATION_LANGUAGE_MISMATCH'
  /** 没有给模型，也找不到可用的翻译模型 */
  | 'AI_MODEL_REQUIRED'
  | 'AI_MODEL_NOT_FOUND';

export interface TranslationVersionFailure {
  ok: false;
  code: TranslationVersionFailureCode;
  /** 出问题的 ID（目前只有找不到的模型），没有时不出现 */
  id?: string;
}

const fail = (code: TranslationVersionFailureCode, id?: string): TranslationVersionFailure => ({
  ok: false,
  code,
  ...(id !== undefined ? { id } : {}),
});

/** 写入时的核对条件；界面已经知道段落在哪一章、用户看到的是什么时给出 */
export interface TranslationVersionWriteOptions {
  /** 段落所在的章节：给了就只在这一章里找，不必在整本书里找 */
  chapterId?: string | undefined;
  /** 用户看到的段落原文：写入时段落的原文已经不是它就拒绝（抛出 PARAGRAPH_SOURCE_CHANGED） */
  expectedOriginalText?: string | undefined;
  /** 给出时，书的目标语言已经不是它就拒绝写入（抛出 BOOK_TARGET_LANGUAGE_CHANGED） */
  expectedBookLanguage?: AppLocale | undefined;
}

interface WriteTarget {
  ok: true;
  book: Novel;
  paragraph: Paragraph;
  chapterId: string;
  options: TranslationVersionWriteOptions;
}

/** 在指定的章节里找段落；章节正文不在内存里时从存储读取 */
async function locateInChapter(
  bookId: string,
  chapterId: string,
  paragraphId: string,
): Promise<{ ok: true; book: Novel; paragraph: Paragraph } | TranslationVersionFailure> {
  const book = getLibraryBook(bookId);
  if (!book) return fail('BOOK_NOT_FOUND');
  const chapter = findChapterInBook(book, chapterId);
  const paragraph = chapter
    ? (await loadChapterParagraphs(chapter)).find((item) => item.id === paragraphId)
    : undefined;
  return paragraph ? { ok: true, book, paragraph } : fail('PARAGRAPH_NOT_FOUND');
}

/** 写入前找到段落；rejectEmpty 时空段落算失败 */
async function locateForWrite(
  bookId: string,
  paragraphId: string,
  rejectEmpty: boolean,
  options: TranslationVersionWriteOptions,
): Promise<WriteTarget | TranslationVersionFailure> {
  let target: { book: Novel; paragraph: Paragraph; chapterId: string };
  if (options.chapterId) {
    const found = await locateInChapter(bookId, options.chapterId, paragraphId);
    if (!found.ok) return found;
    target = { book: found.book, paragraph: found.paragraph, chapterId: options.chapterId };
  } else {
    const found = await locateParagraph(bookId, paragraphId);
    if (!found.ok) return fail(found.code);
    const { paragraph, chapter } = found.location;
    target = { book: found.book, paragraph, chapterId: chapter.id };
  }
  if (rejectEmpty && isEmptyParagraph(target.paragraph.text)) return fail('PARAGRAPH_EMPTY');
  return { ok: true, ...target, options };
}

/** 按 ID 找段落的一个版本；必须属于目标语言 */
function findVersion(
  paragraph: Paragraph,
  translationId: string,
  language: AppLocale,
): { ok: true; translation: Translation } | TranslationVersionFailure {
  if (!paragraph.translations || paragraph.translations.length === 0) {
    return fail('TRANSLATION_HISTORY_EMPTY');
  }
  const translation = paragraph.translations.find((value) => value.id === translationId);
  if (!translation) return fail('TRANSLATION_NOT_FOUND');
  if ((translation.language ?? 'zh-CN') !== language) return fail('TRANSLATION_LANGUAGE_MISMATCH');
  return { ok: true, translation };
}

interface VersionTarget extends WriteTarget {
  /** 要动的版本 */
  translation: Translation;
  /** 目标语言下现在选用的版本；没有时为 null */
  selectedId: string | null;
}

/** 写入前找到段落和它在目标语言下的一个版本 */
async function locateVersionForWrite(
  bookId: string,
  language: AppLocale,
  target: { paragraphId: string; translationId: string },
  rejectEmpty: boolean,
  options: TranslationVersionWriteOptions,
): Promise<VersionTarget | TranslationVersionFailure> {
  const located = await locateForWrite(bookId, target.paragraphId, rejectEmpty, options);
  if (!located.ok) return located;
  const version = findVersion(located.paragraph, target.translationId, language);
  if (!version.ok) return version;
  return {
    ...located,
    translation: version.translation,
    selectedId: getLanguageTranslation(located.paragraph, language)?.id ?? null,
  };
}

/** 对一个段落的一项修改（不含段落 ID 与原文，由 saveEdit 按写入目标补上） */
type VersionEdit =
  | { type: 'update'; translationId: string; text: string }
  | { type: 'select'; translationId: string }
  | { type: 'append'; translation: Translation; selectNew: boolean }
  | { type: 'remove'; translationId: string };

interface SavedEdit {
  /** 保存后的段落 */
  paragraph: Paragraph;
  /** 保存后这一章的全部段落 */
  paragraphs: Paragraph[];
}

/**
 * 保存一条对段落译文的修改并刷新书库。写入经由 translation-write 的 saveParagraphTranslations，
 * 与提交译文、任务结果是同一条路径；书库里留的是界面打开着的那一章。
 */
async function saveEdit(
  bookId: string,
  language: AppLocale,
  target: WriteTarget,
  change: VersionEdit,
): Promise<SavedEdit> {
  const edit: ParagraphTranslationEdit = {
    ...change,
    paragraphId: target.paragraph.id,
    originalText: target.options.expectedOriginalText ?? target.paragraph.text,
  };
  const paragraphs = await saveParagraphTranslations(bookId, target.chapterId, language, [edit], {
    expectedBookLanguage: target.options.expectedBookLanguage,
    keepLoaded: 'openChapter',
  });
  return {
    paragraph: paragraphs.find((paragraph) => paragraph.id === edit.paragraphId)!,
    paragraphs,
  };
}

interface VersionWriteResult {
  ok: true;
  /** 段落所在的章节 */
  chapterId: string;
  /** 段落的原文 */
  originalText: string;
  /** 写入之后这一章的全部段落 */
  paragraphs: Paragraph[];
}

export interface TranslationVersionUpdate extends VersionWriteResult {
  /** 改之前的版本（副本，供撤销） */
  previous: Translation;
}

/** 就地改写一个版本的文字；空段落不改 */
export async function updateTranslationVersion(
  bookId: string,
  language: AppLocale,
  change: { paragraphId: string; translationId: string; text: string },
  options: TranslationVersionWriteOptions = {},
): Promise<TranslationVersionUpdate | TranslationVersionFailure> {
  const target = await locateVersionForWrite(bookId, language, change, true, options);
  if (!target.ok) return target;
  const previous = { ...target.translation };
  const { paragraphs } = await saveEdit(bookId, language, target, {
    type: 'update',
    translationId: change.translationId,
    text: change.text,
  });
  return {
    ok: true,
    chapterId: target.chapterId,
    originalText: target.paragraph.text,
    paragraphs,
    previous,
  };
}

export interface TranslationVersionSelection extends VersionWriteResult {
  /** 原先选用的版本；原先没有选用时为 null */
  previousSelectedId: string | null;
  /** 现在选用的版本 */
  translation: Translation;
}

/** 改选目标语言下的一个版本 */
export async function selectTranslationVersion(
  bookId: string,
  language: AppLocale,
  target: { paragraphId: string; translationId: string },
  options: TranslationVersionWriteOptions = {},
): Promise<TranslationVersionSelection | TranslationVersionFailure> {
  const located = await locateVersionForWrite(bookId, language, target, false, options);
  if (!located.ok) return located;
  const { paragraphs } = await saveEdit(bookId, language, located, {
    type: 'select',
    translationId: target.translationId,
  });
  return {
    ok: true,
    chapterId: located.chapterId,
    originalText: located.paragraph.text,
    paragraphs,
    previousSelectedId: located.selectedId,
    translation: located.translation,
  };
}

export interface TranslationVersionAddition extends VersionWriteResult {
  /** 保存后的新版本 */
  translation: Translation;
  /** 新版本记在哪个模型名下 */
  model: { id: string; name: string };
  /** 新版本现在是不是选用的版本 */
  isSelected: boolean;
  /** 保存后目标语言的版本数 */
  total: number;
}

/**
 * 给段落追加一个版本（文字原样保存）；空段落不加。
 * 模型：给了就用给的，否则沿用段落第一个版本的模型，再否则用翻译任务的模型（尊重本书的覆盖）。
 * select 为 true 时选用新版本；否则保留原先的选用，原先选用的版本不在了才改选。
 */
export async function addTranslationVersion(
  bookId: string,
  language: AppLocale,
  addition: { paragraphId: string; text: string; modelId?: string | undefined; select: boolean },
): Promise<TranslationVersionAddition | TranslationVersionFailure> {
  const target = await locateForWrite(bookId, addition.paragraphId, true, {});
  if (!target.ok) return target;
  const { paragraph, chapterId } = target;
  const aiModelsStore = useAIModelsStore();

  const modelId =
    addition.modelId ||
    paragraph.translations?.[0]?.aiModelId ||
    aiModelsStore.getModelForTask('translation', target.book)?.id;
  if (!modelId) return fail('AI_MODEL_REQUIRED');
  const model = aiModelsStore.getModelById(modelId);
  if (!model) return fail('AI_MODEL_NOT_FOUND', modelId);

  const idGenerator = new UniqueIdGenerator((paragraph.translations ?? []).map((t) => t.id));
  const { paragraph: saved, paragraphs } = await saveEdit(bookId, language, target, {
    type: 'append',
    translation: {
      id: idGenerator.generate(),
      translation: addition.text,
      aiModelId: modelId,
      language,
    },
    selectNew: addition.select,
  });
  // 存储里已有同样文字的版本时不会重复保存，所以按文字找回保存后的版本
  const translation = saved.translations.find(
    (value) => value.language === language && value.translation === addition.text,
  )!;
  return {
    ok: true,
    chapterId,
    originalText: paragraph.text,
    paragraphs,
    translation,
    model: { id: modelId, name: model.name },
    isSelected: getLanguageTranslation(saved, language)?.id === translation.id,
    total: saved.translations.filter((value) => value.language === language).length,
  };
}

export interface TranslationVersionRemoval extends VersionWriteResult {
  /** 被删掉的版本 */
  removed: Translation;
  /** 被删的是不是原先选用的版本 */
  wasSelected: boolean;
  /** 删除之后选用的版本；没有时为 null */
  newSelectedId: string | null;
  /** 删除之后目标语言还剩几个版本 */
  remaining: number;
}

/** 删除段落的一个版本 */
export async function removeTranslationVersion(
  bookId: string,
  language: AppLocale,
  target: { paragraphId: string; translationId: string },
): Promise<TranslationVersionRemoval | TranslationVersionFailure> {
  const located = await locateVersionForWrite(bookId, language, target, false, {});
  if (!located.ok) return located;
  const { paragraph: saved, paragraphs } = await saveEdit(bookId, language, located, {
    type: 'remove',
    translationId: target.translationId,
  });
  return {
    ok: true,
    chapterId: located.chapterId,
    originalText: located.paragraph.text,
    paragraphs,
    removed: located.translation,
    wasSelected: located.selectedId === target.translationId,
    newSelectedId: getLanguageTranslation(saved, language)?.id ?? null,
    remaining: saved.translations.filter((value) => value.language === language).length,
  };
}

/** 撤销时要恢复的一个段落 */
export interface TranslationRestoreRow {
  paragraphId: string;
  /** 段落所在的章节；没有时按段落 ID 去书里找 */
  chapterId?: string | undefined;
  /** 段落的原文（写入时用来确认段落没有变）；没有时从章节正文里取 */
  originalText?: string | undefined;
  /** 要改回原来文字的版本 */
  translations: Translation[];
  /** 给出时一并恢复原先选用的版本；空字符串表示原先没有选用 */
  selectedId?: string | undefined;
}

/**
 * 把一批段落的译文版本恢复原样（撤销用）：各版本改回原来的文字，可同时恢复原先选用的版本。
 * 只动给出的版本与目标语言；一章的修改合在一起写入。书或段落已经不在时抛出
 * BOOK_MISSING / PARAGRAPH_NOT_FOUND。
 */
export async function restoreTranslationVersions(
  bookId: string,
  language: AppLocale,
  rows: readonly TranslationRestoreRow[],
): Promise<void> {
  const groups = new Map<string, ChapterTranslationEditGroup>();
  for (const row of rows) {
    let { chapterId, originalText } = row;
    if (!chapterId) {
      const book = await loadStoredBook(bookId);
      if (!book) throw new Error('BOOK_MISSING');
      const location = await ChapterService.findParagraphLocationAsync(book, row.paragraphId);
      if (!location) throw new Error('PARAGRAPH_NOT_FOUND');
      chapterId = location.chapter.id;
      originalText ??= location.paragraph.text;
    }
    if (originalText === undefined) {
      const content = await ChapterContentService.loadChapterContent(chapterId);
      const paragraph = content?.find((value) => value.id === row.paragraphId);
      if (!paragraph) throw new Error('PARAGRAPH_NOT_FOUND');
      originalText = paragraph.text;
    }
    const target = { paragraphId: row.paragraphId, originalText };
    const edits: ParagraphTranslationEdit[] = row.translations.map((translation) => ({
      ...target,
      type: 'update',
      translationId: translation.id,
      text: translation.translation,
    }));
    if (row.selectedId !== undefined) {
      edits.push({ ...target, type: 'select', translationId: row.selectedId || null });
    }
    groups.set(chapterId, {
      chapterId,
      edits: [...(groups.get(chapterId)?.edits ?? []), ...edits],
    });
  }
  await BookService.editParagraphTranslationGroups(bookId, language, [...groups.values()]);
}

/**
 * 把一章在目标语言下的译文（各段的版本与选用）恢复成快照里的样子，其他语言不动；
 * 界面的撤销 / 重做用它。写入后刷新书库并让这一章的正文留在书库里，带回刷新后的书。
 * 快照里没有这一章的正文时抛出 UNDO_CHAPTER_CONTENT_MISSING。
 */
export async function restoreChapterTranslations(
  snapshot: Novel,
  chapterId: string,
  language: AppLocale,
): Promise<Novel | undefined> {
  await BookService.restoreTranslationHistory(snapshot, chapterId, language);
  return useBooksStore().refreshBookFromStorage(snapshot.id, chapterId);
}
