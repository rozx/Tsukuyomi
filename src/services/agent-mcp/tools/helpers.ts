import { findChapterInBook, getLibraryBook } from 'src/services/agent-base/library/book-access';
import type { AppLocale } from 'src/models/locale';
import type { Chapter, CharacterSetting, Novel, Terminology } from 'src/models/novel';
import { describeCharacter, describeTerm } from 'src/services/agent-base/worldbuilding/entities';
import { catalogParameter, catalogParameters } from 'src/services/agent-base/tooling/tool-catalog';
import type {
  ToolFieldsOptions,
  ToolOperation,
  ToolParameterOptions,
  ToolParameterRef,
  ToolParameterSchema,
} from 'src/services/agent-base/tooling/tool-catalog';
import { titleOriginal } from 'src/services/localization/title-edit';
import { walkBookChapters } from 'src/utils/book-chapters';
import { agentMcpError, type AgentMcpExecutionContext, type AgentMcpToolError } from '../types';

export function describeChapters(book: Novel, include: (chapter: Chapter) => boolean) {
  return Array.from(walkBookChapters(book))
    .filter(({ chapter }) => include(chapter))
    .map(({ chapter, volume }) => ({
      chapter_id: chapter.id,
      volume_id: volume.id,
      title_original: titleOriginal(chapter.title),
      ...(chapter.webUrl ? { url: chapter.webUrl } : {}),
    }));
}

export function resolveBookFromArgs(
  args: Record<string, unknown>,
  ctx: AgentMcpExecutionContext,
): { ok: true; book: Novel; targetLanguage: AppLocale } | { ok: false; error: AgentMcpToolError } {
  const resolved = ctx.resolveBookId(args.book_id as string | undefined);
  if (!resolved.ok) return { ok: false, error: resolved.error };

  const book = getLibraryBook(resolved.bookId);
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

/**
 * 取用工具目录（agent-base/tooling/tool-catalog）里的参数：类型、取值与说明和站内工具是同一份定义，
 * 说明里的工具名与参数写法换成外部的。只对外部成立的补充用 note 接在后面。
 */
export function sharedParameter(
  ref: ToolParameterRef,
  options: Omit<ToolParameterOptions, 'audience'> = {},
): ToolParameterSchema {
  return catalogParameter(ref, { ...options, audience: 'external' });
}

/** 取用工具目录里一道工序的全部参数（外部工具与站内工具参数相同时用） */
export function sharedParameters(
  operation: ToolOperation,
  options: ToolFieldsOptions = {},
): Record<string, ToolParameterSchema> {
  return catalogParameters(operation, { ...options, audience: 'external' }).properties;
}

/** 各工具共用的 book_id 参数 */
export const BOOK_ID_PROPERTY = sharedParameter('shared.book_id');

/** 各搜索工具共用的 fuzzy 参数 */
export const FUZZY_PROPERTY = sharedParameter('shared.fuzzy');

/** 术语的外部输出格式；目标语言的译名由基底（agent-base/worldbuilding/entities）选取 */
export function formatTermSummary(term: Terminology, language: AppLocale) {
  const view = describeTerm(term, language);
  return {
    id: view.id,
    name: view.name,
    translation: view.translation,
    description: view.description ?? '',
  };
}

/** 角色的外部输出格式；目标语言的译名与别名由基底（agent-base/worldbuilding/entities）选取 */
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
