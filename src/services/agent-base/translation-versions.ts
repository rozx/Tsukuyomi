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
import { loadStoredBook, refreshBookKeepingOpenChapter } from './book-access';
import { locateParagraph } from './paragraphs';

/**
 * 基底 · 段落的译文版本：列出一个段落在目标语言下的各个版本，追加、改写、选用、删除其中一个，
 * 以及撤销时把版本恢复原样。站内工具（get_paragraph_info、get_translation_history、
 * add_translation、update_translation、select_translation、remove_translation）与聊天里的
 * 撤销经由这里；这里只给数据与原因代码，说明文字由工具自己写。
 */

/** 段落在目标语言下的各个版本，按保存的先后；旧数据里没有标语言的版本算简体中文 */
function versionsInLanguage(paragraph: Paragraph, language: AppLocale): Translation[] {
  return (paragraph.translations ?? []).filter((value) => (value.language ?? 'zh-CN') === language);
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

interface WriteTarget {
  ok: true;
  book: Novel;
  paragraph: Paragraph;
  chapterId: string;
}

/** 写入前找到段落；rejectEmpty 时空段落算失败 */
async function locateForWrite(
  bookId: string,
  paragraphId: string,
  rejectEmpty: boolean,
): Promise<WriteTarget | TranslationVersionFailure> {
  const found = await locateParagraph(bookId, paragraphId);
  if (!found.ok) return fail(found.code);
  const { paragraph, chapter } = found.location;
  if (rejectEmpty && isEmptyParagraph(paragraph.text)) return fail('PARAGRAPH_EMPTY');
  return { ok: true, book: found.book, paragraph, chapterId: chapter.id };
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
): Promise<VersionTarget | TranslationVersionFailure> {
  const located = await locateForWrite(bookId, target.paragraphId, rejectEmpty);
  if (!located.ok) return located;
  const version = findVersion(located.paragraph, target.translationId, language);
  if (!version.ok) return version;
  return {
    ...located,
    translation: version.translation,
    selectedId: getLanguageTranslation(located.paragraph, language)?.id ?? null,
  };
}

/** 保存一条对段落译文的修改并刷新书库，返回保存后的段落 */
async function saveEdit(
  bookId: string,
  chapterId: string,
  language: AppLocale,
  edit: ParagraphTranslationEdit,
): Promise<Paragraph> {
  const saved = await BookService.editParagraphTranslations(bookId, chapterId, language, [edit]);
  await refreshBookKeepingOpenChapter(bookId);
  return saved.content.find((paragraph) => paragraph.id === edit.paragraphId)!;
}

interface VersionWriteResult {
  ok: true;
  /** 段落所在的章节 */
  chapterId: string;
  /** 段落的原文 */
  originalText: string;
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
): Promise<TranslationVersionUpdate | TranslationVersionFailure> {
  const target = await locateVersionForWrite(bookId, language, change, true);
  if (!target.ok) return target;
  const previous = { ...target.translation };
  await saveEdit(bookId, target.chapterId, language, {
    type: 'update',
    paragraphId: change.paragraphId,
    originalText: target.paragraph.text,
    translationId: change.translationId,
    text: change.text,
  });
  return { ok: true, chapterId: target.chapterId, originalText: target.paragraph.text, previous };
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
): Promise<TranslationVersionSelection | TranslationVersionFailure> {
  const located = await locateVersionForWrite(bookId, language, target, false);
  if (!located.ok) return located;
  await saveEdit(bookId, located.chapterId, language, {
    type: 'select',
    paragraphId: target.paragraphId,
    originalText: located.paragraph.text,
    translationId: target.translationId,
  });
  return {
    ok: true,
    chapterId: located.chapterId,
    originalText: located.paragraph.text,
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
  const target = await locateForWrite(bookId, addition.paragraphId, true);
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
  const saved = await saveEdit(bookId, chapterId, language, {
    type: 'append',
    paragraphId: addition.paragraphId,
    originalText: paragraph.text,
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
  const located = await locateVersionForWrite(bookId, language, target, false);
  if (!located.ok) return located;
  const saved = await saveEdit(bookId, located.chapterId, language, {
    type: 'remove',
    paragraphId: target.paragraphId,
    originalText: located.paragraph.text,
    translationId: target.translationId,
  });
  return {
    ok: true,
    chapterId: located.chapterId,
    originalText: located.paragraph.text,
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
