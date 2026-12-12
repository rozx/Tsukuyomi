import { normalizeTextList } from 'src/services/agent-base/library/book-info';
import { withBuiltinGuidance } from './shared-descriptions';
import type { AppLocale } from 'src/models/locale';
import type { Chapter, Novel } from 'src/models/novel';
import type { AgentMcpWriteMode } from 'src/models/settings';
import {
  checkChapterSearchAvailability,
  queryRelevantChapters,
} from 'src/services/agent-base/chapters/chapter-search';
import {
  InvalidSearchPatternError,
  countKeywordOccurrences,
} from 'src/services/agent-base/chapters/paragraph-scan';
import {
  resolveChapterScope,
  searchBookParagraphs,
  type ParagraphSearchOutcome,
  type ParagraphSearchTarget,
} from 'src/services/agent-base/chapters/paragraph-search';
import {
  applyTranslationReplacements,
  planTranslationReplacements,
  type ReplacementCursor,
} from 'src/services/agent-base/translation/translation-replace';
import { titleOriginal } from 'src/services/localization/title-edit';
import { buildExternalTranslationModelId } from 'src/utils/translation-model-label';
import {
  agentMcpError,
  type AgentMcpExecutionContext,
  type AgentMcpToolError,
  type AgentMcpToolSpec,
} from '../types';
import { BOOK_ID_PROPERTY, FUZZY_PROPERTY, resolveBookFromArgs, sharedParameter } from './helpers';
import { TOOL_LIMITS } from 'src/services/agent-base/tooling/tool-catalog';
import {
  parseLimit,
  parseNonNegativeInt,
  readTrimmedString,
} from 'src/services/agent-base/tooling/tool-args';

/** 外部搜索段落默认返回 20 条（站内每条命中还带相关记忆，默认 1 条）；上限两边相同 */
const SEARCH_DEFAULT_LIMIT = 20;
const MAX_KEYWORDS = 20;
const MAX_CHAPTERS_PER_KEYWORD = 20;
const REPLACE_SAMPLE_COUNT = 10;

interface ScanScope {
  book: Novel;
  targetLanguage: AppLocale;
  chapters: Chapter[];
}

/**
 * 确定扫描范围：给了 chapter_id 就只扫该章节，否则按卷章顺序扫全书。
 * search_paragraphs 另外可以只搜某一卷（volume_id）、只搜某章之前的章节（before_chapter_id），
 * 两者可以同时用：翻译时查前文已有的译法用后者，不会被后面还没翻译的章节占满名额，也不会剧透。
 * 范围本身由基底的 resolveChapterScope 确定，这里只读参数、把原因写成错误响应。
 */
function resolveScanScope(
  args: Record<string, unknown>,
  ctx: AgentMcpExecutionContext,
  options: { allowVolumeAndBefore?: boolean } = {},
): { ok: true; scope: ScanScope } | { ok: false; error: AgentMcpToolError } {
  const resolved = resolveBookFromArgs(args, ctx);
  if (!resolved.ok) return resolved;
  const { book, targetLanguage } = resolved;

  const scoped = resolveChapterScope(book, {
    chapterId: readTrimmedString(args.chapter_id),
    ...(options.allowVolumeAndBefore
      ? {
          volumeId: readTrimmedString(args.volume_id),
          beforeChapterId: readTrimmedString(args.before_chapter_id),
        }
      : {}),
  });
  if (scoped.ok) return { ok: true, scope: { book, targetLanguage, chapters: scoped.chapters } };
  if (scoped.reason === 'CONFLICTING_SCOPE') {
    return {
      ok: false,
      error: agentMcpError(
        'INVALID_ARGS',
        'chapter_id cannot be combined with volume_id or before_chapter_id.',
      ),
    };
  }
  return {
    ok: false,
    error:
      scoped.reason === 'VOLUME_NOT_FOUND'
        ? agentMcpError('VOLUME_NOT_FOUND', `Volume not found: ${scoped.id}`)
        : agentMcpError('CHAPTER_NOT_FOUND', `Chapter not found: ${scoped.id}`),
  };
}

function parseSearchTarget(value: unknown, fallback: ParagraphSearchTarget): ParagraphSearchTarget {
  return value === 'original' || value === 'translation' || value === 'both' ? value : fallback;
}

async function executeSearchParagraphs(
  args: Record<string, unknown>,
  ctx: AgentMcpExecutionContext,
) {
  const query = readTrimmedString(args.query);
  if (!query) return agentMcpError('INVALID_ARGS', 'query must be a non-empty string.');
  const useRegex = args.regex === true;
  const fuzzy = args.fuzzy === true;
  if (fuzzy && useRegex) {
    return agentMcpError('INVALID_ARGS', 'fuzzy and regex cannot be used together.');
  }

  const resolved = resolveScanScope(args, ctx, { allowVolumeAndBefore: true });
  if (!resolved.ok) return resolved.error;
  const { book, targetLanguage, chapters } = resolved.scope;

  const searchIn = parseSearchTarget(args.search_in, 'both');
  const offset = parseNonNegativeInt(args.offset, 0);
  const order = args.order === 'desc' ? 'desc' : 'asc';
  const caseSensitive = args.case_sensitive === true;
  let result: ParagraphSearchOutcome;
  try {
    // 搜索本身与站内工具共用基底的 searchBookParagraphs；这个工具一律线性扫描，
    // 结果按阅读顺序（或倒序）并可翻页
    result = await searchBookParagraphs(chapters, targetLanguage, {
      match: useRegex
        ? { kind: 'regex', pattern: query, caseSensitive }
        : { kind: 'keywords', keywords: [query], fuzzy, caseSensitive },
      searchIn,
      translatedOnly: args.only_translated === true,
      limit: parseLimit(args.limit, SEARCH_DEFAULT_LIMIT, TOOL_LIMITS.paragraphSearch.max),
      engine: { kind: 'scan', order, offset },
    });
  } catch (error) {
    if (error instanceof InvalidSearchPatternError) {
      return agentMcpError('INVALID_REGEX', error.message);
    }
    throw error;
  }

  return {
    book_id: book.id,
    target_language: targetLanguage,
    query,
    regex: useRegex,
    fuzzy,
    search_in: searchIn,
    order,
    searched_chapter_count: chapters.length,
    matches: result.hits.map((hit) => ({
      chapter_id: hit.chapter.id,
      chapter_title: titleOriginal(hit.chapter.title),
      index: hit.index,
      id: hit.paragraph.id,
      text: hit.paragraph.text,
      translation: hit.translation || null,
    })),
    has_more: result.hasMore,
    next_offset: result.hasMore ? offset + result.hits.length : null,
  };
}

async function executeCountOccurrences(
  args: Record<string, unknown>,
  ctx: AgentMcpExecutionContext,
) {
  const keywords = normalizeTextList(args.keywords);
  if (keywords.length === 0) {
    return agentMcpError('INVALID_ARGS', 'keywords must be a non-empty array of strings.');
  }
  if (keywords.length > MAX_KEYWORDS) {
    return agentMcpError('INVALID_ARGS', `At most ${MAX_KEYWORDS} keywords per call.`);
  }

  const resolved = resolveScanScope(args, ctx);
  if (!resolved.ok) return resolved.error;
  const { book, targetLanguage, chapters } = resolved.scope;
  // 词频只统计一侧：原文（默认）或当前选用的译文
  const searchIn = args.search_in === 'translation' ? 'translation' : 'original';
  const fuzzy = args.fuzzy === true;

  // 统计本身与站内工具共用 agent-base/chapters/paragraph-scan；这个工具不区分大小写
  const tallies = await countKeywordOccurrences(chapters, targetLanguage, {
    keywords,
    searchIn,
    fuzzy,
    caseSensitive: false,
  });

  return {
    book_id: book.id,
    target_language: targetLanguage,
    search_in: searchIn,
    fuzzy,
    searched_chapter_count: chapters.length,
    occurrences: tallies.map((tally) => ({
      keyword: tally.keyword,
      total_count: tally.totalCount,
      paragraph_count: tally.paragraphCount,
      chapter_count: tally.chapters.length,
      // 出现最多的章节排在前面；次数相同时保持章节顺序
      chapters: tally.chapters
        .map(({ chapter, count }) => ({
          chapter_id: chapter.id,
          chapter_title: titleOriginal(chapter.title),
          count,
        }))
        .sort((x, y) => y.count - x.count)
        .slice(0, MAX_CHAPTERS_PER_KEYWORD),
    })),
  };
}

/** 续传位置写成「章节 ID:段落 ID」；格式不对时返回 null */
function parseReplaceCursor(cursor: string): ReplacementCursor | null {
  const separator = cursor.lastIndexOf(':');
  if (separator <= 0 || separator === cursor.length - 1) return null;
  return { chapterId: cursor.slice(0, separator), paragraphId: cursor.slice(separator + 1) };
}

async function executeReplaceInTranslations(
  args: Record<string, unknown>,
  ctx: AgentMcpExecutionContext,
) {
  const find = typeof args.find === 'string' ? args.find : '';
  const replaceWith = typeof args.replace_with === 'string' ? args.replace_with : null;
  if (!find.trim()) return agentMcpError('INVALID_ARGS', 'find must be a non-empty string.');
  if (replaceWith === null) return agentMcpError('INVALID_ARGS', 'replace_with must be a string.');
  if (find === replaceWith) {
    return agentMcpError('INVALID_ARGS', 'find and replace_with are identical.');
  }

  const resolved = resolveScanScope(args, ctx);
  if (!resolved.ok) return resolved.error;
  const { scope } = resolved;

  const dryRun = args.dry_run === true;
  const writeMode: AgentMcpWriteMode =
    args.write_mode === 'overwrite' || args.write_mode === 'append'
      ? args.write_mode
      : ctx.defaultWriteMode;
  const invalidCursor = () =>
    agentMcpError(
      'INVALID_CURSOR',
      'cursor does not point to a paragraph in the searched chapters. Pass the next_cursor of the previous call unchanged and keep the same chapter_id; if the chapter was edited since, start over with dry_run=true.',
    );
  const cursorText = readTrimmedString(args.cursor);
  const cursor = cursorText ? parseReplaceCursor(cursorText) : undefined;
  if (cursor === null) return invalidCursor();
  const originalContains = readTrimmedString(args.original_contains);

  // 找出要改的段落与写入都在基底（与站内工具共用）；这个工具按字面子串匹配、默认区分大小写
  const plan = await planTranslationReplacements(scope.chapters, scope.targetLanguage, {
    find: [find],
    replaceWith,
    match: 'substring',
    caseSensitive: args.case_sensitive !== false,
    ...(originalContains
      ? { originalFilter: { keywords: [originalContains], match: 'substring' } }
      : {}),
    max: parseLimit(args.max_paragraphs, TOOL_LIMITS.replace.default, TOOL_LIMITS.replace.max),
    ...(cursor ? { cursor } : {}),
  });
  if (!plan.ok) return invalidCursor();
  const { planned, skippedEmpty } = plan;
  const nextCursor = plan.nextCursor
    ? `${plan.nextCursor.chapterId}:${plan.nextCursor.paragraphId}`
    : null;

  if (!dryRun && planned.length > 0) {
    await applyTranslationReplacements(scope.book.id, scope.targetLanguage, planned, {
      ...(writeMode === 'overwrite'
        ? { mode: 'overwrite' }
        : {
            mode: 'append',
            modelId: buildExternalTranslationModelId(
              ctx.channel,
              typeof args.model_label === 'string' ? args.model_label : undefined,
            ),
          }),
      expectedBookLanguage: scope.targetLanguage,
      refreshLibrary: true,
    });
  }

  const perChapter = new Map<string, number>();
  for (const item of planned) {
    perChapter.set(item.chapterId, (perChapter.get(item.chapterId) ?? 0) + 1);
  }

  return {
    book_id: scope.book.id,
    target_language: scope.targetLanguage,
    dry_run: dryRun,
    write_mode: writeMode,
    replaced_paragraph_count: planned.length,
    replacement_count: planned.reduce((sum, item) => sum + item.count, 0),
    skipped_empty_count: skippedEmpty,
    has_more: nextCursor !== null,
    // 还有剩余时，下一次调用把它作为 cursor 传入，从停下的位置继续。
    // 预览没有写入任何内容，不给续传位置：把它带进正式替换会跳过预览过的那一批
    next_cursor: dryRun ? null : nextCursor,
    chapters: [...perChapter.entries()].map(([chapterId, count]) => ({
      chapter_id: chapterId,
      paragraph_count: count,
    })),
    samples: planned.slice(0, REPLACE_SAMPLE_COUNT).map((item) => ({
      chapter_id: item.chapterId,
      id: item.paragraph.id,
      before: item.before,
      after: item.after,
    })),
  };
}

async function executeSearchChapters(args: Record<string, unknown>, ctx: AgentMcpExecutionContext) {
  const resolved = resolveBookFromArgs(args, ctx);
  if (!resolved.ok) return resolved.error;
  const { book, targetLanguage } = resolved;

  const query = readTrimmedString(args.query);
  if (!query) return agentMcpError('INVALID_ARGS', 'query must be a non-empty string.');

  // 能不能用、条数上限（默认 5，最多 20）与查询都在基底，与站内的 query_chapter 共用
  const availability = checkChapterSearchAvailability();
  if (!availability.available) {
    return availability.reason === 'not_ready'
      ? agentMcpError(
          'EMBEDDING_NOT_READY',
          'The local embedding model is still loading. Retry shortly, or use search_paragraphs with keywords instead.',
          { status: availability.status },
        )
      : agentMcpError(
          'EMBEDDING_DISABLED',
          'Semantic chapter search needs local embedding, which is turned off in Tsukuyomi settings (or unavailable on this device). Ask the user to enable it, or use search_paragraphs with keywords instead.',
        );
  }

  const { matches: chapters, diagnostics } = await queryRelevantChapters(
    book.id,
    query,
    targetLanguage,
    {
      limit: args.limit,
      subqueries: args.subqueries,
      contrast: args.contrast,
      rerank: args.rerank,
    },
  );
  return { book_id: book.id, query, chapters, diagnostics };
}

export const agentMcpSearchTools: AgentMcpToolSpec[] = [
  {
    name: 'search_paragraphs',
    description:
      'Search paragraphs across the whole book (or one chapter) by keyword or regular expression, in the original text, the currently selected translation, or both. Returns each match with its chapter, so you can find where a word or phrase appears without reading every chapter. Matches come in reading order by default; in a long book, wording often settles over time, so to see how the most recent chapters rendered a word, pass order "desc" together with before_chapter_id.',
    category: 'translation',
    permission: 'read_only',
    readOnlyHint: true,
    requiresBookStore: true,
    inputSchema: {
      type: 'object',
      properties: {
        book_id: BOOK_ID_PROPERTY,
        query: {
          type: 'string',
          description:
            'Keyword (substring) to look for, or a regular expression when regex=true. Set fuzzy=true to also match slightly different spellings.',
        },
        regex: {
          type: 'boolean',
          description: 'Treat query as a JavaScript regular expression (default false).',
        },
        case_sensitive: {
          type: 'boolean',
          description: 'Match case exactly (default false).',
        },
        fuzzy: FUZZY_PROPERTY,
        search_in: {
          type: 'string',
          enum: ['original', 'translation', 'both'],
          description: 'Which text to search (default both).',
        },
        chapter_id: sharedParameter('find_paragraph_by_keywords.chapter_id'),
        before_chapter_id: {
          type: 'string',
          description:
            'Only search chapters that come before this chapter in reading order. Use it while translating to look up how earlier chapters rendered a word, without later (untranslated) chapters using up the limit or spoiling the plot. Cannot be combined with chapter_id.',
        },
        volume_id: {
          type: 'string',
          description:
            'Only search chapters of this volume (can be combined with before_chapter_id, not with chapter_id).',
        },
        only_translated: sharedParameter('find_paragraph_by_keywords.only_translated', {
          note: 'Applied before limit/offset.',
        }),
        order: {
          type: 'string',
          enum: ['asc', 'desc'],
          description:
            'asc (default) returns matches in reading order from the first chapter; desc starts from the last searched chapter and goes backwards (within a chapter, later paragraphs first), so limit keeps the matches closest to the end. Keep the same order when paging with offset.',
        },
        // 上限与站内相同；站内每条命中还带相关记忆，默认只取 1 条，这里默认 20 条
        limit: sharedParameter('find_paragraph_by_keywords.limit', {
          limits: { default: SEARCH_DEFAULT_LIMIT },
        }),
        offset: sharedParameter('shared.offset'),
      },
      required: ['query'],
    },
    execute: executeSearchParagraphs,
  },
  {
    name: 'count_occurrences',
    description: withBuiltinGuidance(
      'count_occurrences',
      'Count how often each keyword appears across the whole book (or one chapter), with paragraph count and per-chapter distribution. Counts the original text by default; set search_in="translation" to count the currently selected translations (e.g. how many places still use an old rendering).',
    ),
    category: 'translation',
    permission: 'read_only',
    readOnlyHint: true,
    requiresBookStore: true,
    inputSchema: {
      type: 'object',
      properties: {
        book_id: BOOK_ID_PROPERTY,
        keywords: sharedParameter('get_occurrences_by_keywords.keywords', {
          note: `Case-insensitive, at most ${MAX_KEYWORDS}.`,
        }),
        search_in: {
          type: 'string',
          enum: ['original', 'translation'],
          description: 'Which text to count in (default original).',
        },
        fuzzy: sharedParameter('get_occurrences_by_keywords.fuzzy', {
          note: 'Keywords shorter than 4 characters still need an exact match.',
        }),
        chapter_id: {
          type: 'string',
          description: 'Limit counting to one chapter (omit to count the whole book).',
        },
      },
      required: ['keywords'],
    },
    execute: executeCountOccurrences,
  },
  {
    name: 'replace_in_translations',
    description:
      'Find and replace literal text inside the currently selected translations across the whole book (or one chapter), e.g. to apply a renamed term everywhere. Use dry_run=true first to preview. By default each changed paragraph gets a new translation version (the old one is kept); write_mode="overwrite" edits the current version in place.',
    category: 'translation',
    permission: 'translate_and_edit',
    readOnlyHint: false,
    requiresBookStore: true,
    serializeWritesPerBook: true,
    inputSchema: {
      type: 'object',
      properties: {
        book_id: BOOK_ID_PROPERTY,
        find: { type: 'string', description: 'Literal text to find in translations.' },
        replace_with: {
          type: 'string',
          description: 'Replacement text. Paragraphs that would become blank are skipped.',
        },
        original_contains: {
          type: 'string',
          description:
            'Only touch paragraphs whose original text contains this (case-insensitive). Use it to avoid replacing unrelated uses of the same word.',
        },
        case_sensitive: {
          type: 'boolean',
          description: 'Match the case of find exactly (default true).',
        },
        chapter_id: sharedParameter('batch_replace_translations.chapter_id'),
        dry_run: {
          type: 'boolean',
          description: 'Preview only: report what would change without writing (default false).',
        },
        max_paragraphs: sharedParameter('batch_replace_translations.max_paragraphs', {
          note: 'When has_more is true, call again with cursor set to the returned next_cursor.',
        }),
        cursor: {
          type: 'string',
          description:
            'Continue from where the previous call stopped: pass its next_cursor unchanged, with the same find, replace_with and chapter_id. A dry run never returns next_cursor (nothing was written), so start the real run without cursor. Always use it to continue — calling again without it starts from the beginning, which replaces the same text twice when replace_with contains find (e.g. "王" → "王子").',
        },
        write_mode: {
          type: 'string',
          enum: ['append', 'overwrite'],
          description:
            'append adds a new translation version and selects it; overwrite edits the selected version in place. Defaults to the user setting.',
        },
        model_label: {
          type: 'string',
          description: 'Optional external model/agent label recorded on new versions.',
        },
      },
      required: ['find', 'replace_with'],
    },
    execute: executeReplaceInTranslations,
  },
  {
    name: 'search_chapters',
    description: withBuiltinGuidance(
      'search_chapters',
      'Find the chapters most relevant to a natural-language question (semantic + keyword ranking), e.g. "the chapter where they first reach the tower". Requires local embedding to be enabled in Tsukuyomi; otherwise use search_paragraphs.',
    ),
    category: 'library',
    permission: 'read_only',
    readOnlyHint: true,
    requiresBookStore: true,
    inputSchema: {
      type: 'object',
      properties: {
        book_id: BOOK_ID_PROPERTY,
        query: sharedParameter('query_chapter.query'),
        subqueries: sharedParameter('query_chapter.subqueries'),
        contrast: sharedParameter('query_chapter.contrast'),
        rerank: sharedParameter('query_chapter.rerank'),
        limit: sharedParameter('query_chapter.limit'),
      },
      required: ['query'],
    },
    execute: executeSearchChapters,
  },
];
