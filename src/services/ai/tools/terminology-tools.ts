import {
  deleteEntity,
  describeTerm,
  entitiesInChapter,
  findEntity,
  searchEntities,
  writeEntity,
} from 'src/services/agent-base/worldbuilding/entities';
import { countKeywordOccurrences } from 'src/services/agent-base/chapters/paragraph-scan';
import { catalogTool, TOOL_LIMITS } from 'src/services/agent-base/tooling/tool-catalog';
import { paginate } from 'src/services/agent-base/tooling/tool-args';
import { describeTool, toolDefinition } from 'src/services/agent-base/tooling/tool-descriptions';
import { AGENT_LOCALE, translateText } from 'src/i18n/translate';
import type { AppLocale } from 'src/models/locale';
import type { Terminology } from 'src/models/novel';
import { listBookChapters } from 'src/utils/book-chapters';
import { LocalizedError } from 'src/utils/localized-error';
import { requireValidKeywords, resolveBookSync } from './chapter-scope-helpers';
import { entityIssueError } from './entity-tool-feedback';
import { findRelatedMemories } from 'src/services/agent-base/worldbuilding/memories';
import { bookToolContext, fuzzyMatches, relatedMemoriesField } from './tool-feedback';
import type { ToolDefinition } from './types';

/**
 * 术语工具。校验、查找、筛选与写入都在基底（agent-base/worldbuilding/entities），与外部 Agent 的
 * upsert_terms / list_terms / delete_terms 共用；这里只解析参数、上报操作（供撤销）
 * 并把结果写成工具 JSON。
 */

/** 回退搜索最大返回条目数，避免 token 膨胀 */
const MAX_FALLBACK_RESULTS = 10;

/** 术语在工具结果里的写法（译名取执行语言） */
function serializeTerm(term: Terminology, language: AppLocale) {
  const view = describeTerm(term, language);
  return {
    id: view.id,
    name: view.name,
    translation: view.translation,
    description: view.description,
  };
}

export const terminologyTools: ToolDefinition[] = [
  {
    definition: catalogTool('create_term'),
    handler: async (args, context) => {
      const { bookId, onAction, language } = bookToolContext(context);
      const result = await writeEntity(
        'term',
        bookId,
        language,
        {
          input: { name: args.name, translation: args.translation, description: args.description },
        },
        { mode: 'create', emptyTranslation: 'clear' },
      );
      if (!result.ok) throw entityIssueError('term', result.issue, undefined);
      const term = result.entity;

      // 通过 onAction 回调传递操作信息，统一由 handleActionInfoToast 处理 toast
      onAction?.({ type: 'create', entity: 'term', data: term });

      return JSON.stringify({
        success: true,
        message: translateText(AGENT_LOCALE, 'aiEntityFeedback.termCreated'),
        term: serializeTerm(term, language),
      });
    },
  },
  {
    definition: toolDefinition('get_term', {
      type: 'object',
      properties: {
        name: {
          type: 'string',
          description: describeTool('get_term.parameters.properties.name'),
        },
        include_memory: {
          type: 'boolean',
          description: describeTool('get_term.parameters.properties.include_memory'),
        },
      },
      required: ['name'],
    }),
    handler: async (args, context) => {
      const { bookId, onAction, language } = bookToolContext(context);
      const rawArgs = args as { name: string; include_memory?: boolean };
      const { include_memory = true } = rawArgs;
      // 类型守卫：确保 name 为有效字符串
      const name = typeof rawArgs.name === 'string' ? rawArgs.name.trim() : '';
      if (!name) {
        throw new LocalizedError('TERM_NAME_REQUIRED', 'aiEntityFeedback.termNameRequired', {});
      }

      const book = resolveBookSync(bookId);

      const allTerms = book.terminologies ?? [];
      const found = findEntity(allTerms, { name });
      if (found.status === 'ambiguous') throw entityIssueError('term', 'NAME_AMBIGUOUS', undefined);

      if (found.status !== 'found') {
        // 精确匹配没有：给出名称、译名或说明里含有它的条目
        const fallbackMatches = searchEntities('term', allTerms, [name], { language });
        if (fallbackMatches.length > 0) {
          onAction?.({
            type: 'read',
            entity: 'term',
            data: { name, tool_name: 'get_term (fallback search)' },
          });

          // 限制返回条目数，避免 token 膨胀
          const { items: limitedMatches, ...matchSummary } = fuzzyMatches(
            fallbackMatches,
            MAX_FALLBACK_RESULTS,
            name,
          );
          return JSON.stringify({
            ...matchSummary,
            terms: limitedMatches.map((t) => serializeTerm(t, language)),
          });
        }

        return JSON.stringify({
          success: false,
          error_code: 'TERM_NOT_FOUND',
          message: translateText(AGENT_LOCALE, 'aiEntityFeedback.termNoMatch', { name }),
        });
      }
      const term = found.entity;

      // 报告读取操作
      if (onAction) {
        onAction({
          type: 'read',
          entity: 'term',
          data: {
            name,
            tool_name: 'get_term',
          },
        });
      }

      // 搜索相关记忆
      let relatedMemories: Array<{ id: string; summary: string }> = [];
      if (include_memory && bookId) {
        try {
          relatedMemories = await findRelatedMemories(bookId, [name], 5, language);
        } catch (error) {
          // 静默失败，不影响主要功能
          console.warn('Failed to search related memories:', error);
        }
      }

      return JSON.stringify({
        success: true,
        term: serializeTerm(term, language),
        ...(include_memory && relatedMemories.length > 0
          ? { related_memories: relatedMemories }
          : {}),
      });
    },
  },
  {
    definition: catalogTool('update_term'),
    handler: async (args, context) => {
      const { bookId, onAction, language } = bookToolContext(context);
      const termId = args.term_id as string | undefined;
      if (!termId) throw entityIssueError('term', 'TARGET_REQUIRED', undefined);

      // 空字符串的译名表示清除执行语言下的译名
      const result = await writeEntity(
        'term',
        bookId,
        language,
        { id: termId, input: { translation: args.translation, description: args.description } },
        { mode: 'update', emptyTranslation: 'clear' },
      );
      if (!result.ok) throw entityIssueError('term', result.issue, termId);
      const term = result.entity;

      // previousData 是改之前的副本，用于 revert
      onAction?.({
        type: 'update',
        entity: 'term',
        data: term,
        ...(result.previous ? { previousData: result.previous } : {}),
      });

      return JSON.stringify({
        success: true,
        message: translateText(AGENT_LOCALE, 'aiEntityFeedback.termUpdated'),
        term: serializeTerm(term, language),
      });
    },
  },
  {
    definition: catalogTool('delete_term'),
    handler: async (args, context) => {
      const { bookId, onAction } = bookToolContext(context);
      const termId = args.term_id as string | undefined;
      if (!termId) throw entityIssueError('term', 'TARGET_REQUIRED', undefined);

      const result = await deleteEntity('term', bookId, termId);
      if (!result.ok) throw entityIssueError('term', result.issue, termId);

      // previousData 是删之前的副本，用于在 toast 中显示详细信息和 revert
      onAction?.({
        type: 'delete',
        entity: 'term',
        data: { id: termId, name: result.previous.name },
        previousData: result.previous,
      });

      return JSON.stringify({
        success: true,
        message: translateText(AGENT_LOCALE, 'aiEntityFeedback.termDeleted'),
      });
    },
  },
  {
    definition: catalogTool('list_terms'),
    handler: async (args, context) => {
      const { bookId, onAction, language } = bookToolContext(context);
      const { chapter_id, all_chapters = false } = args as {
        chapter_id?: string;
        all_chapters?: boolean;
      };
      const book = resolveBookSync(bookId);

      // 报告读取操作
      if (onAction) {
        onAction({
          type: 'read',
          entity: 'term',
          data: {
            tool_name: 'list_terms',
            chapter_id,
          },
        });
      }

      // all_chapters 为 false 且提供了 chapter_id 时，只留在该章原文里出现的术语
      const scoped =
        !all_chapters && chapter_id
          ? await entitiesInChapter('term', book, chapter_id)
          : (book.terminologies ?? []);

      // 分页与外部 Agent 的同名工具相同：默认返回全部，给了 limit 时不超过目录里的上限
      const {
        page: terms,
        has_more,
        next_offset,
      } = paginate(scoped, args, {
        defaultLimit: null,
        maxLimit: TOOL_LIMITS.entityList.max,
      });

      return JSON.stringify({
        success: true,
        terms: terms.map((term) => serializeTerm(term, language)),
        total: terms.length,
        has_more,
        next_offset,
        all_terms_count: book.terminologies?.length || 0,
        ...(chapter_id ? { chapter_id } : {}),
        ...(all_chapters ? { all_chapters: true } : {}),
      });
    },
  },
  {
    definition: catalogTool('search_terms_by_keywords'),
    handler: async (args, context) => {
      const { bookId, onAction, language } = bookToolContext(context);
      const {
        keywords,
        translation_only = false,
        include_memory = true,
        fuzzy = false,
      } = args as {
        keywords: string[];
        translation_only?: boolean;
        include_memory?: boolean;
        fuzzy?: boolean;
      };
      const validKeywords = requireValidKeywords(keywords);

      const book = resolveBookSync(bookId);

      // 报告读取操作
      if (onAction) {
        onAction({
          type: 'read',
          entity: 'term',
          data: {
            tool_name: 'search_terms_by_keywords',
            keywords: validKeywords,
          },
        });
      }

      // 名称、译名或说明匹配任一关键词即可（OR 逻辑）；translation_only 时只看译名。
      // 匹配规则在基底，与外部 Agent 的 list_terms 共用。
      const filteredTerms = searchEntities('term', book.terminologies ?? [], validKeywords, {
        language,
        fuzzy,
        translationOnly: translation_only,
      });

      return JSON.stringify({
        success: true,
        terms: filteredTerms.map((term) => serializeTerm(term, language)),
        count: filteredTerms.length,
        ...(await relatedMemoriesField(include_memory, bookId, validKeywords, language)),
      });
    },
  },
  {
    definition: catalogTool('get_occurrences_by_keywords'),
    handler: async (args, context) => {
      const { bookId, onAction, language } = bookToolContext(context);
      const { keywords, fuzzy = false } = args as {
        keywords: string[];
        fuzzy?: boolean;
      };
      if (!keywords || !Array.isArray(keywords) || keywords.length === 0) {
        throw new LocalizedError('KEYWORDS_REQUIRED', 'aiEntityFeedback.keywordsRequired', {});
      }
      const validKeywords = keywords.filter(
        (k) => k && typeof k === 'string' && k.trim().length > 0,
      );

      // 报告读取操作
      if (onAction) {
        onAction({
          type: 'read',
          entity: 'term',
          data: {
            tool_name: 'get_occurrences_by_keywords',
            keywords: validKeywords,
          },
        });
      }

      // 统计与外部 Agent 的工具共用 agent-base/chapters/paragraph-scan：一次扫描统计全部关键词，
      // 只统计段落原文。这个工具的精确统计区分大小写；模糊统计在基底里始终不区分。
      const book = resolveBookSync(bookId);
      const chapters = listBookChapters(book);
      const tallies = await countKeywordOccurrences(chapters, language, {
        keywords: validKeywords,
        searchIn: 'original',
        fuzzy,
        caseSensitive: true,
      });
      const occurrences = tallies.map((tally) => ({
        keyword: tally.keyword,
        occurrences: tally.chapters.map(({ chapter, count }) => ({
          chapterId: chapter.id,
          count,
        })),
        total_count: tally.totalCount,
      }));

      return JSON.stringify({
        success: true,
        occurrences,
        total_keywords: occurrences.length,
      });
    },
  },
];
