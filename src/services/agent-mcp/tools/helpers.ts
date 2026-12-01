import { findChapterInBook } from 'src/services/agent-base/book-access';
import { translateText } from 'src/i18n/translate';
import type { AppLocale } from 'src/models/locale';
import type { Chapter, CharacterSetting, Novel, Terminology } from 'src/models/novel';
import { describeCharacter, describeTerm } from 'src/services/agent-base/entities';
import { titleOriginal } from 'src/services/localization/title-edit';
import { useBooksStore } from 'src/stores/books';
import { useSettingsStore } from 'src/stores/settings';
import { agentMcpError, type AgentMcpExecutionContext, type AgentMcpToolError } from '../types';

export function resolveDefaultVolumeTitle(): string {
  return translateText(useSettingsStore().uiLocale, 'aiImportErrors.defaultVolume');
}

export function describeChapters(book: Novel, include: (chapter: Chapter) => boolean) {
  return (book.volumes ?? []).flatMap((volume) =>
    (volume.chapters ?? []).filter(include).map((chapter) => ({
      chapter_id: chapter.id,
      volume_id: volume.id,
      title_original: titleOriginal(chapter.title),
      ...(chapter.webUrl ? { url: chapter.webUrl } : {}),
    })),
  );
}

export function resolveBookFromArgs(
  args: Record<string, unknown>,
  ctx: AgentMcpExecutionContext,
): { ok: true; book: Novel; targetLanguage: AppLocale } | { ok: false; error: AgentMcpToolError } {
  const resolved = ctx.resolveBookId(args.book_id as string | undefined);
  if (!resolved.ok) return { ok: false, error: resolved.error };

  const book = useBooksStore().getBookById(resolved.bookId);
  if (!book) {
    return {
      ok: false,
      error: agentMcpError('BOOK_NOT_FOUND', `Book not found: ${resolved.bookId}`),
    };
  }
  return { ok: true, book, targetLanguage: book.targetLanguage ?? 'zh-CN' };
}

export function resolveBookAndChapterFromArgs(
  args: Record<string, unknown>,
  ctx: AgentMcpExecutionContext,
):
  | { ok: true; book: Novel; chapter: Chapter; targetLanguage: AppLocale }
  | { ok: false; error: AgentMcpToolError } {
  const bookRes = resolveBookFromArgs(args, ctx);
  if (!bookRes.ok) return bookRes;

  const chapterId = typeof args.chapter_id === 'string' ? args.chapter_id.trim() : '';
  if (!chapterId) {
    return { ok: false, error: agentMcpError('CHAPTER_ID_REQUIRED', 'chapter_id is required.') };
  }
  const chapter = findChapterInBook(bookRes.book, chapterId);
  if (!chapter) {
    return {
      ok: false,
      error: agentMcpError('CHAPTER_NOT_FOUND', `Chapter not found: ${chapterId}`),
    };
  }
  return {
    ok: true,
    book: bookRes.book,
    chapter,
    targetLanguage: bookRes.targetLanguage,
  };
}

/** 各搜索工具共用的 fuzzy 参数说明 */
export const FUZZY_PROPERTY = {
  type: 'boolean',
  description:
    'Fuzzy matching (default false = exact substring). When true, text that differs slightly from the query also matches: about one differing character per 4 characters of query, so typos and variant spellings are found. Queries shorter than 4 characters still need an exact match.',
};

/** 读取字符串数组参数：去掉首尾空白、空项与重复项（规范化在基底，与站内工具共用） */

/** 术语的外部输出格式；目标语言的译名由基底（agent-base/entities）选取 */
export function formatTermSummary(term: Terminology, language: AppLocale) {
  const view = describeTerm(term, language);
  return {
    id: view.id,
    name: view.name,
    translation: view.translation,
    description: view.description ?? '',
  };
}

/** 角色的外部输出格式；目标语言的译名与别名由基底（agent-base/entities）选取 */
export function formatCharacterSummary(char: CharacterSetting, language: AppLocale) {
  const view = describeCharacter(char, language);
  return {
    id: view.id,
    name: view.name,
    translation: view.translation,
    sex: view.sex ?? null,
    description: view.description ?? '',
    speaking_style: view.speakingStyle ?? '',
    aliases: view.aliases.map((alias) => ({ name: alias.name, translation: alias.translation })),
  };
}
