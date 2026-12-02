import { cloneDeep } from 'lodash';
import { isAppLocale, type AppLocale } from 'src/models/locale';
import type { Chapter, CoverImage, Novel, Volume } from 'src/models/novel';
import { normalizeNameTranslations } from 'src/services/localization/normalize';
import { getNameTranslation } from 'src/services/localization/selection';
import { titleOriginal, type TitleEdit } from 'src/services/localization/title-edit';
import { useBooksStore } from 'src/stores/books';
import { resolveTaskChunkSize } from '../chunk/chunk-formatter';
import {
  INSTRUCTION_TASKS,
  planInstructionsUpdate,
  type InstructionTask,
} from '../worldbuilding/special-instructions';

/**
 * 基底 · 书籍信息与标题：卷章标题的呈现、书籍信息（作者、简介、标签、别名）的规范化与写入、
 * 章节标题的修改。站内工具（get_book_info、list_chapters、update_book_info、
 * update_chapter_title 等）与外部 Agent（MCP）的工具（get_book、update_book、
 * update_chapter_title）都走这里；两边只在参数写法、各自的校验与结果格式上不同。
 * 界面上的书籍表单（另可改书名、来源网址、封面、清空卷章）与收藏也经由这里。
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

/** 把算好的字段修改写进书库并带回更新后的书；没有要改的字段时不写入 */
async function writeBookFields(
  book: Novel,
  plan: { fields: readonly string[]; updates: Partial<Novel> },
): Promise<Novel> {
  const booksStore = useBooksStore();
  if (plan.fields.length > 0) await booksStore.updateBook(book.id, plan.updates);
  return booksStore.getBookById(book.id) ?? book;
}

/** 写入算好的书籍信息修改（planBookInfoUpdate 的结果）；没有要改的字段时不写入 */
export async function saveBookInfo(book: Novel, plan: BookInfoPlan): Promise<BookInfoSaveResult> {
  const previous = snapshotBookInfo(book);
  return { previous, book: await writeBookFields(book, plan) };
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

/**
 * 书籍表单给出的修改：作者、简介、标签、别名之外，还可以改书名、来源网址、封面，
 * 或清空全部卷章。没有给的字段不动。
 */
export interface BookDetailsInput extends BookInfoInput {
  title?: unknown;
  /** 来源网址列表；空数组表示清除 */
  webUrl?: unknown;
  /** 封面；null 表示清除 */
  cover?: CoverImage | null;
  /** true 时清空全部卷与章节 */
  removeAllChapters?: boolean;
}

type BookDetailsField = 'title' | 'webUrl' | 'cover' | 'volumes' | BookInfoField;

/** 书上这些字段的值；值为 undefined 表示这个字段没有值 */
export type BookDetailsSnapshot = Partial<Pick<Novel, BookDetailsField>>;

export type BookDetailsPlan =
  | { ok: false; reason: 'TITLE_REQUIRED' | 'INVALID_WEB_URL' }
  | {
      ok: true;
      /** 实际要改的字段 */
      fields: BookDetailsField[];
      /** 传给书库的修改；值为 undefined 表示清除该字段 */
      updates: BookDetailsSnapshot;
    };

/**
 * 算出一次书籍表单的修改，不写入。书名去掉首尾空白且不能为空；来源网址去掉空项与重复项，
 * 只接受 http / https；作者、简介、标签、别名按 planBookInfoUpdate 的规则。
 */
export function planBookDetailsUpdate(input: BookDetailsInput): BookDetailsPlan {
  const fields: BookDetailsField[] = [];
  const updates: BookDetailsSnapshot = {};
  if (typeof input.title === 'string') {
    const title = input.title.trim();
    if (!title) return { ok: false, reason: 'TITLE_REQUIRED' };
    updates.title = title;
    fields.push('title');
  }
  if (Array.isArray(input.webUrl)) {
    const urls = normalizeTextList(input.webUrl);
    if (!urls.every(isHttpUrl)) return { ok: false, reason: 'INVALID_WEB_URL' };
    updates.webUrl = urls.length > 0 ? urls : undefined;
    fields.push('webUrl');
  }
  if (input.cover !== undefined) {
    updates.cover = input.cover ?? undefined;
    fields.push('cover');
  }
  if (input.removeAllChapters) {
    updates.volumes = [];
    fields.push('volumes');
  }
  const info = planBookInfoUpdate(input);
  return {
    ok: true,
    fields: [...fields, ...info.fields],
    updates: { ...updates, ...info.updates },
  };
}

export interface BookDetailsSaveResult {
  /** 改之前这些字段的值，只含这次改到的字段（供撤销） */
  previous: BookDetailsSnapshot;
  /** 更新后的书 */
  book: Novel;
}

/** 写入算好的书籍表单修改（planBookDetailsUpdate 的结果）；没有要改的字段时不写入 */
export async function saveBookDetails(
  book: Novel,
  plan: Extract<BookDetailsPlan, { ok: true }>,
): Promise<BookDetailsSaveResult> {
  const previous: BookDetailsSnapshot = {};
  for (const field of plan.fields) {
    // 卷章结构恢复时不能给 undefined：那表示「不动」而不是「清空」
    Object.assign(previous, {
      [field]: field === 'volumes' ? cloneDeep(book.volumes ?? []) : cloneDeep(book[field]),
    });
  }
  return { previous, book: await writeBookFields(book, plan) };
}

/**
 * 撤销一次书籍表单的修改：把 saveBookDetails 带回的字段写回去。
 * 只动那次改到的字段，之后别的流程写入的内容不受影响。
 */
export async function restoreBookDetails(
  bookId: string,
  previous: BookDetailsSnapshot,
): Promise<void> {
  if (Object.keys(previous).length === 0) return;
  await useBooksStore().updateBook(bookId, previous);
}

/** 收藏或取消收藏一本书；书不在书库里时不做任何事 */
export async function setBookStarred(bookId: string, starred: boolean): Promise<boolean> {
  const booksStore = useBooksStore();
  if (!booksStore.getBookById(bookId)) return false;
  await booksStore.updateBook(bookId, { starred });
  return true;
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
  /** 写入时核对的原文标题（之前读到的那个）；不给时以传入章节现在的原文为准 */
  expectedOriginal?: string;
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
    expectedOriginal: options.expectedOriginal ?? titleOriginal(chapter.title),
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

/** 界面表单写入标题时的核对条件 */
export interface TitleSaveOptions {
  /** 表单打开时读到的原文标题；写入时原文已经不是它就拒绝。不给时以现在的原文为准 */
  expectedOriginal?: string;
  /** 给出时，书的目标语言已经不是它就拒绝写入 */
  expectedBookLanguage?: AppLocale;
}

/**
 * 撤销一次标题修改要做的写入：原文没改时把目标语言的译文改回去；原文改过时连同原先各语言的
 * 译文一起恢复（改原文会清空全部译文）。extras 是章节上要一并改回的字段与原先所在的卷。
 */
function buildTitleUndo(
  edit: TitleEdit,
  before: Chapter['title'],
  language: AppLocale,
  extras: Pick<TitleEdit, 'updates' | 'targetVolumeId'> = {},
): TitleEdit {
  const owner = normalizeNameTranslations(
    typeof before === 'string'
      ? { original: before, translation: { id: '', translation: '', aiModelId: '' } }
      : cloneDeep(before),
    0,
  );
  const original = titleOriginal(before);
  const { translation: _translation, targetVolumeId: _target, updates: _updates, ...rest } = edit;
  const undo: TitleEdit = {
    ...rest,
    ...extras,
    expectedOriginal: edit.original ?? edit.expectedOriginal,
  };
  if (original !== undo.expectedOriginal) {
    undo.original = original;
    undo.restoreTranslations = owner.translationsByLanguage!;
  } else {
    undo.translation = getNameTranslation(owner, language)?.translation ?? '';
  }
  return undo;
}

async function writeTitleEdit(
  bookId: string,
  language: AppLocale,
  edit: TitleEdit,
  expectedBookLanguage: AppLocale | undefined,
): Promise<void> {
  const booksStore = useBooksStore();
  if (expectedBookLanguage)
    await booksStore.editTitle(bookId, language, edit, expectedBookLanguage);
  else await booksStore.editTitle(bookId, language, edit);
}

/** 撤销一次卷标题或章节表单的修改（updateVolumeTitle / saveChapterDetails 带回的 undo） */
export async function undoTitleEdit(
  bookId: string,
  language: AppLocale,
  undo: TitleEdit,
): Promise<void> {
  await writeTitleEdit(bookId, language, undo, undefined);
}

export type VolumeTitleUpdateResult =
  | { ok: false; reason: 'TITLE_REQUIRED' }
  | {
      ok: true;
      /** 撤销这次修改用（交给 undoTitleEdit） */
      undo: TitleEdit;
    };

/**
 * 修改卷标题：译文写进 language 对应的语言，可同时改原文。原文与译文都去掉首尾空白，
 * 原文不能为空。
 */
export async function updateVolumeTitle(
  bookId: string,
  volume: Volume,
  language: AppLocale,
  change: ChapterTitleChange,
  options: TitleSaveOptions = {},
): Promise<VolumeTitleUpdateResult> {
  const original = change.original?.trim();
  if (change.original !== undefined && !original) return { ok: false, reason: 'TITLE_REQUIRED' };
  const edit: TitleEdit = {
    kind: 'volume',
    id: volume.id,
    expectedOriginal: options.expectedOriginal ?? titleOriginal(volume.title),
    ...(original !== undefined ? { original } : {}),
    ...(change.translation !== undefined ? { translation: change.translation.trim() } : {}),
  };
  const undo = buildTitleUndo(edit, volume.title, language);
  await writeTitleEdit(bookId, language, edit, options.expectedBookLanguage);
  return { ok: true, undo };
}

/** 各类任务的指令存在书或章节的哪个字段上 */
const INSTRUCTION_FIELDS = {
  translation: 'translationInstructions',
  polish: 'polishInstructions',
  proofreading: 'proofreadingInstructions',
} as const satisfies Record<InstructionTask, keyof Chapter & keyof Novel>;

type InstructionFieldValues = Partial<
  Record<(typeof INSTRUCTION_FIELDS)[InstructionTask], string | undefined>
>;

/**
 * 表单给出的指令（整体替换）要写成的字段值：按 special-instructions 的规则去掉首尾空白，
 * 空的写成 undefined（清除）。没有给的任务不出现。
 */
function planInstructionFields(
  holder: InstructionFieldValues,
  instructions: Partial<Record<InstructionTask, string>> | undefined,
): InstructionFieldValues {
  const fields: InstructionFieldValues = {};
  const plan = planInstructionsUpdate(holder, instructions ?? {}, 'replace');
  if (!plan.ok) return fields;
  for (const task of INSTRUCTION_TASKS) {
    const value = plan.next[task];
    if (value !== undefined) fields[INSTRUCTION_FIELDS[task]] = value || undefined;
  }
  return fields;
}

/** 章节表单给出的修改；没有给的项不动 */
export interface ChapterDetailsChange extends ChapterTitleChange {
  /** 来源网址；空字符串清除 */
  webUrl?: string;
  /** 章节级的特殊指令（整体替换）；空字符串清除 */
  instructions?: Partial<Record<InstructionTask, string>>;
  /** 换到这一卷，放在卷尾；就是现在的卷时不算移动 */
  targetVolumeId?: string;
}

export type ChapterDetailsSaveResult =
  | { ok: false; reason: 'TITLE_REQUIRED' | 'INVALID_WEB_URL' | 'VOLUME_NOT_FOUND' }
  | {
      ok: true;
      /** 是否换了卷 */
      moved: boolean;
      /** 撤销这次修改用（交给 undoTitleEdit） */
      undo: TitleEdit;
    };

/**
 * 保存章节表单：标题（原文与目标语言的译文）、来源网址、章节级指令，以及换到另一卷，
 * 合成一次写入。文字都去掉首尾空白；原文标题不能为空，来源网址只接受 http / https，
 * 指令按 special-instructions 的替换规则。校验顺序：标题、来源网址、目标卷。
 */
export async function saveChapterDetails(
  bookId: string,
  chapter: Chapter,
  language: AppLocale,
  change: ChapterDetailsChange,
  options: TitleSaveOptions = {},
): Promise<ChapterDetailsSaveResult> {
  const original = change.original?.trim();
  if (change.original !== undefined && !original) return { ok: false, reason: 'TITLE_REQUIRED' };

  const updates: NonNullable<TitleEdit['updates']> = {};
  const previous: NonNullable<TitleEdit['updates']> = {};
  if (change.webUrl !== undefined) {
    const webUrl = change.webUrl.trim();
    if (webUrl && !isHttpUrl(webUrl)) return { ok: false, reason: 'INVALID_WEB_URL' };
    updates.webUrl = webUrl || undefined;
    previous.webUrl = chapter.webUrl;
  }
  const instructionFields = planInstructionFields(chapter, change.instructions);
  for (const field of Object.keys(instructionFields) as Array<keyof InstructionFieldValues>) {
    updates[field] = instructionFields[field];
    previous[field] = chapter[field];
  }

  const volumes = useBooksStore().getBookById(bookId)?.volumes ?? [];
  const sourceVolumeId = volumes.find((volume) =>
    (volume.chapters ?? []).some((item) => item.id === chapter.id),
  )?.id;
  const moved = change.targetVolumeId !== undefined && change.targetVolumeId !== sourceVolumeId;
  if (moved && !volumes.some((volume) => volume.id === change.targetVolumeId)) {
    return { ok: false, reason: 'VOLUME_NOT_FOUND' };
  }

  const edit: TitleEdit = {
    kind: 'chapter',
    id: chapter.id,
    expectedOriginal: options.expectedOriginal ?? titleOriginal(chapter.title),
    ...(original !== undefined ? { original } : {}),
    ...(change.translation !== undefined ? { translation: change.translation.trim() } : {}),
    updates,
    ...(moved ? { targetVolumeId: change.targetVolumeId! } : {}),
  };
  const undo = buildTitleUndo(edit, chapter.title, language, {
    updates: previous,
    ...(moved && sourceVolumeId ? { targetVolumeId: sourceVolumeId } : {}),
  });
  await writeTitleEdit(bookId, language, edit, options.expectedBookLanguage);
  return { ok: true, moved, undo };
}

/** 书籍级的翻译设置（翻译设置面板维护，作用于全书）；没有给的项不动 */
export interface BookTranslationSettingsInput {
  targetLanguage?: unknown;
  preserveIndents?: boolean | undefined;
  normalizeSymbolsOnDisplay?: boolean | undefined;
  normalizeTitleOnDisplay?: boolean | undefined;
  translationChunkSize?: number | undefined;
  skipAskUser?: boolean | undefined;
  enableOriginalTextValidation?: boolean | undefined;
  taskModelOverrides?: Novel['taskModelOverrides'];
  /** 书籍级的特殊指令（整体替换）；空字符串清除 */
  instructions?: Partial<Record<InstructionTask, string>> | undefined;
}

const BOOK_SETTING_FLAGS = [
  'preserveIndents',
  'normalizeSymbolsOnDisplay',
  'normalizeTitleOnDisplay',
  'skipAskUser',
  'enableOriginalTextValidation',
] as const;

export type BookTranslationSettingsResult =
  | { ok: false; reason: 'BOOK_NOT_FOUND' | 'INVALID_LOCALE' }
  | {
      ok: true;
      /** 有没有写入（什么都没给时不写入） */
      changed: boolean;
    };

/**
 * 保存书籍级的翻译设置：只写给出的项，免得只改一项时把别的设置重置成默认值。
 * 目标语言必须是支持的语言；每块字数收敛到允许的范围；书籍级指令按 special-instructions
 * 的替换规则。
 */
export async function saveBookTranslationSettings(
  bookId: string,
  input: BookTranslationSettingsInput,
): Promise<BookTranslationSettingsResult> {
  const booksStore = useBooksStore();
  const book = booksStore.getBookById(bookId);
  if (!book) return { ok: false, reason: 'BOOK_NOT_FOUND' };

  const updates: Partial<Novel> = {};
  if (input.targetLanguage !== undefined) {
    if (!isAppLocale(input.targetLanguage)) return { ok: false, reason: 'INVALID_LOCALE' };
    updates.targetLanguage = input.targetLanguage;
  }
  for (const flag of BOOK_SETTING_FLAGS) {
    const value = input[flag];
    if (value !== undefined) updates[flag] = value;
  }
  if (input.translationChunkSize !== undefined) {
    updates.translationChunkSize = resolveTaskChunkSize(input.translationChunkSize);
  }
  if (input.taskModelOverrides !== undefined) updates.taskModelOverrides = input.taskModelOverrides;
  Object.assign(updates, planInstructionFields(book, input.instructions));

  if (Object.keys(updates).length === 0) return { ok: true, changed: false };
  await booksStore.updateBook(bookId, updates);
  return { ok: true, changed: true };
}
