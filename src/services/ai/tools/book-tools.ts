import type { MessageKey } from 'src/i18n/types';
import { AGENT_LOCALE, translateText } from 'src/i18n/translate';
import { toolErrorJson, caughtToolErrorJson } from './tool-feedback';
import type { AppLocale } from 'src/models/locale';
import {
  countChaptersInVolumes,
  formatTitle,
  planBookInfoUpdate,
  saveBookInfo,
  updateChapterTitle,
  type BookInfoField,
  type BookInfoPlan,
  type BookInfoSnapshot,
} from 'src/services/agent-base/book-info';
import { countChapterProgress } from 'src/services/agent-base/chapter-progress';
import {
  checkChapterSearchAvailability,
  queryRelevantChapters,
} from 'src/services/agent-base/chapter-search';
import { toolDefinition } from 'src/services/agent-base/tool-descriptions';
import { describeTool } from 'src/services/agent-base/tool-descriptions';
import { BookService } from 'src/services/book-service';
import { ChapterContentService } from 'src/services/chapter-content-service';
import { ChapterService } from 'src/services/chapter-service';
import { useBooksStore } from 'src/stores/books';
import { getLanguageTranslation } from 'src/services/localization/selection';
import { titleOriginal } from 'src/services/localization/title-edit';
import { getChapterDisplayTitle } from 'src/utils/novel-utils';
import { parseToolArgs, type ToolDefinition, type ToolContext } from './types';
import type { Chapter, Novel, Volume } from 'src/models/novel';
import { searchRelatedMemoriesHybrid } from './memory-helper';
import {
  moveChapters,
  moveChaptersParameters,
  readMoveChaptersRequest,
  type MoveChaptersFailure,
} from 'src/services/library-structure/move-chapters';

/**
 * 统一的 JSON 错误响应构造器
 */

/**
 * 统一的 bookId 校验 + 加载：若缺失返回 error JSON，否则返回 book。
 * 多个工具处理器共享此前置样板。
 */
async function resolveBookByIdOrError(
  bookId: string | null | undefined,
): Promise<{ kind: 'error'; json: string } | { kind: 'ok'; bookId: string; book: Novel }> {
  if (!bookId) {
    return {
      kind: 'error',
      json: toolErrorJson('BOOK_ID_REQUIRED', 'aiEntityFeedback.bookRequired'),
    };
  }
  const book = await BookService.getBookById(bookId);
  if (!book) {
    return {
      kind: 'error',
      json: toolErrorJson('BOOK_NOT_FOUND', 'aiEntityFeedback.bookMissing', {
        id: bookId,
      }),
    };
  }
  return { kind: 'ok', bookId, book };
}

/**
 * 处理 chapter.content 的懒加载：从 IndexedDB 按需读取并回填
 */
async function ensureChapterContentLoaded(chapter: Chapter): Promise<void> {
  if (chapter.content !== undefined) return;
  const content = await ChapterContentService.loadChapterContent(chapter.id);
  chapter.content = content || [];
  chapter.contentLoaded = true;
}

/**
 * 章节的段落数与翻译进度。paragraphCount 是全部段落数（含空段落），offset / limit 分页按它算；
 * translatableCount 与 translatedCount 取自基底的进度定义（空段落不计，目标语言下选用的
 * 译文非空才算已译），与外部 Agent 的工具看到的数字一致。
 */
interface ChapterTranslationStats {
  paragraphCount: number;
  translatableCount: number;
  translatedCount: number;
}

/** 统计一章已加载的正文；正文没有加载时都是 0 */
function countChapterTranslationStats(
  chapter: Chapter,
  language: AppLocale,
): ChapterTranslationStats {
  const content = chapter.content || [];
  const progress = countChapterProgress(content, language);
  return {
    paragraphCount: content.length,
    translatableCount: progress.total,
    translatedCount: progress.translated,
  };
}

/** 标题在工具响应里的常用写法；原文与译文取自基底的 formatTitle */
function formatTitleFields(
  title: Chapter['title'] | Volume['title'],
  language: AppLocale,
): {
  title_original: string;
  title_translation: string;
} {
  const { original, translation } = formatTitle(title, language);
  return { title_original: original, title_translation: translation };
}

interface VolumeLike {
  id: string;
  title: Volume['title'];
}

function formatVolumeResponse(
  volume: VolumeLike | undefined | null,
  language: AppLocale,
): { id: string; title: string; title_translation: string } | null {
  if (!volume) return null;
  const { original, translation } = formatTitle(volume.title, language);
  return { id: volume.id, title: original, title_translation: translation };
}

/**
 * 使用章节标题做一次混合记忆搜索（若启用 include_memory）
 */
async function fetchChapterRelatedMemories(
  bookId: string,
  chapter: Chapter,
  includeMemory: boolean,
  language: AppLocale,
): Promise<Array<{ id: string; summary: string }>> {
  if (!includeMemory || !bookId) return [];
  const original = titleOriginal(chapter.title);
  return searchRelatedMemoriesHybrid(
    bookId,
    [{ type: 'chapter', id: chapter.id }],
    original ? [original] : [],
    5,
    language,
  );
}

function summarizeVolumeForBookInfo(
  v: Volume,
  language: AppLocale,
): {
  title: string;
  translation: string;
  chapter_count: number;
  chapters: Array<{ title: string; translation: string }> | undefined;
} {
  const { original, translation } = formatTitle(v.title, language);
  return {
    title: original,
    translation,
    chapter_count: v.chapters?.length || 0,
    chapters: v.chapters?.map((c) => {
      const chapterTitle = formatTitle(c.title, language);
      return { title: chapterTitle.original, translation: chapterTitle.translation };
    }),
  };
}

function buildBookInfoStats(book: Novel): {
  total_volumes: number;
  total_chapters: number;
  total_terms: number;
  total_characters: number;
} {
  return {
    total_volumes: book.volumes?.length || 0,
    total_chapters: countChaptersInVolumes(book.volumes),
    total_terms: book.terminologies?.length || 0,
    total_characters: book.characterSettings?.length || 0,
  };
}

/**
 * 构造 get_book_info 工具返回的结构（书籍元信息 + 卷章结构 + 统计）
 */
function buildGetBookInfoPayload(
  book: Novel,
  language: AppLocale = 'zh-CN',
): {
  id: string;
  title: string;
  author: string;
  description: string;
  tags: string[];
  notes: Array<{ id: string; text: string; createdAt: Date }>;
  structure: Array<{
    title: string;
    translation: string | undefined;
    chapter_count: number;
    chapters: Array<{ title: string; translation: string | undefined }> | undefined;
  }>;
  stats: {
    total_volumes: number;
    total_chapters: number;
    total_terms: number;
    total_characters: number;
  };
} {
  const notes =
    book.notes?.map((n) => ({
      id: n.id,
      text: n.text,
      createdAt: n.createdAt,
    })) || [];

  const structure = book.volumes?.map((v) => summarizeVolumeForBookInfo(v, language)) || [];

  return {
    id: book.id,
    title: book.title,
    author: book.author || translateText(AGENT_LOCALE, 'aiBookFeedback.unknown'),
    description: book.description || translateText(AGENT_LOCALE, 'aiBookFeedback.none'),
    tags: book.tags || [],
    notes,
    structure,
    stats: buildBookInfoStats(book),
  };
}

/**
 * 若开启 include_memory 则按书名/作者拉一次混合记忆搜索,否则返回空数组
 */
async function maybeFetchBookRelatedMemories(
  book: Novel,
  bookId: string | null | undefined,
  includeMemory: boolean,
  language: AppLocale,
): Promise<Array<{ id: string; summary: string }>> {
  if (!includeMemory || !bookId) return [];
  const keywords: string[] = [];
  if (book.title) keywords.push(book.title);
  if (book.author) keywords.push(book.author);
  return searchRelatedMemoriesHybrid(bookId, [{ type: 'book', id: bookId }], keywords, 5, language);
}

/**
 * 收集用户可读的已更新字段中文标签
 */
function collectUpdatedFieldLabels(plan: BookInfoPlan): string[] {
  const labels: Array<[BookInfoField, MessageKey]> = [
    ['description', 'aiBookFeedback.description'],
    ['tags', 'aiBookFeedback.tags'],
    ['author', 'aiBookFeedback.author'],
    ['alternateTitles', 'aiBookFeedback.aliases'],
  ];
  return labels
    .filter(([field]) => plan.fields.includes(field))
    .map(([, key]) => translateText(AGENT_LOCALE, key));
}

/**
 * 字符串字段的 old/new 对比（缺省回退到「无」）
 */
function describeStringFieldDiff(
  previous: string | undefined,
  current: string | undefined,
): { old: string; new: string } {
  return {
    old: previous || translateText(AGENT_LOCALE, 'aiBookFeedback.none'),
    new: current || translateText(AGENT_LOCALE, 'aiBookFeedback.none'),
  };
}

/**
 * 数组字段的 old/new 对比（缺省回退到空数组）
 */
function describeArrayFieldDiff<T>(
  previous: T[] | undefined,
  current: T[] | undefined,
): { old: T[]; new: T[] } {
  return { old: previous || [], new: current || [] };
}

/**
 * 构建返回体中 updated_fields 的 old/new 对比结构
 */
function buildBookInfoUpdatedFieldsDiff(
  plan: BookInfoPlan,
  previous: BookInfoSnapshot,
): Record<string, unknown> {
  const { updates } = plan;
  const has = (field: BookInfoField) => plan.fields.includes(field);
  return {
    ...(has('description')
      ? { description: describeStringFieldDiff(previous.description, updates.description) }
      : {}),
    ...(has('tags') ? { tags: describeArrayFieldDiff(previous.tags, updates.tags) } : {}),
    ...(has('author') ? { author: describeStringFieldDiff(previous.author, updates.author) } : {}),
    ...(has('alternateTitles')
      ? {
          alternate_titles: describeArrayFieldDiff(
            previous.alternateTitles,
            updates.alternateTitles,
          ),
        }
      : {}),
  };
}

/**
 * 将整本书的章节扁平化为 list_chapters 工具使用的简化结构
 */
function flattenBookChaptersForList(
  book: Novel,
  language: AppLocale,
): Array<{ id: string; title_original: string; title_translation: string }> {
  return (book.volumes ?? []).flatMap((volume) =>
    (volume?.chapters ?? [])
      .filter(Boolean)
      .map((chapter) => ({ id: chapter.id, ...formatTitleFields(chapter.title, language) })),
  );
}

/**
 * 对章节段落做分页切片，返回切片后的段落数据与分页元信息
 */
function paginateChapterParagraphs(
  chapter: Chapter,
  offset: number,
  limit: number,
  paragraphCount: number,
  language: AppLocale = 'zh-CN',
): {
  paragraphs: Array<{
    id: string;
    text: string;
    translation: string;
    hasTranslation: boolean;
    translationCount: number;
  }>;
  chapterContent: string;
  effectiveOffset: number;
  effectiveEnd: number;
  hasMore: boolean;
} {
  const effectiveOffset = Math.min(offset, paragraphCount);
  const effectiveEnd = Math.min(effectiveOffset + limit, paragraphCount);
  const slicedParagraphs = chapter.content?.slice(effectiveOffset, effectiveEnd) || [];
  const paragraphs = slicedParagraphs.map((para) => {
    const selectedTranslation = getLanguageTranslation(para, language);
    return {
      id: para.id,
      text: para.text,
      translation: selectedTranslation?.translation || '',
      hasTranslation: !!selectedTranslation,
      translationCount:
        para.translations?.filter((value) => (value.language ?? 'zh-CN') === language).length || 0,
    };
  });
  return {
    paragraphs,
    chapterContent: slicedParagraphs.map((p) => p.text).join('\n'),
    effectiveOffset,
    effectiveEnd,
    hasMore: effectiveEnd < paragraphCount,
  };
}

/**
 * 构造相邻章节（前/后一章）工具：参数 schema 完全一致，只有名称与错误文案不同。
 * 统一成一个工厂可消除两个 tool 定义里 schema 段的重复。
 */
function buildAdjacentChapterTool(spec: {
  name: 'get_previous_chapter' | 'get_next_chapter';
  direction: 'previous' | 'next';
  notFoundError: MessageKey;
  errorMessage: MessageKey;
}): ToolDefinition {
  return {
    definition: toolDefinition(spec.name, {
      type: 'object',
      properties: {
        chapter_id: {
          type: 'string',
          description: describeTool(spec.name + '.parameters.properties.chapter_id'),
        },
        include_memory: {
          type: 'boolean',
          description: describeTool(spec.name + '.parameters.properties.include_memory'),
        },
        summary_only: {
          type: 'boolean',
          description: describeTool(spec.name + '.parameters.properties.summary_only'),
        },
        limit: {
          type: 'number',
          description: describeTool(spec.name + '.parameters.properties.limit'),
        },
        offset: {
          type: 'number',
          description: describeTool(spec.name + '.parameters.properties.offset'),
        },
      },
      required: ['chapter_id'],
    }),
    handler: async (args, { bookId, onAction, languages }) =>
      handleAdjacentChapterTool(
        args,
        bookId,
        onAction,
        {
          direction: spec.direction,
          toolName: spec.name,
          notFoundError: spec.notFoundError,
          errorMessage: spec.errorMessage,
        },
        languages?.targetLanguage ?? 'zh-CN',
      ),
  };
}

/**
 * 按方向取相邻章节（前一章 / 后一章），统一 ChapterService 调用
 */
function getAdjacentChapter(book: Novel, chapterId: string, direction: 'previous' | 'next') {
  return direction === 'previous'
    ? ChapterService.getPreviousChapter(book, chapterId)
    : ChapterService.getNextChapter(book, chapterId);
}

/**
 * 发送相邻章节工具的读取操作回调（onAction 为空时跳过）
 */
function emitAdjacentReadAction(
  onAction: ToolContext['onAction'],
  chapterId: string,
  chapterTitle: string,
  toolName: 'get_previous_chapter' | 'get_next_chapter',
): void {
  if (!onAction) return;
  onAction({
    type: 'read',
    entity: 'chapter',
    data: {
      chapter_id: chapterId,
      chapter_title: chapterTitle,
      tool_name: toolName,
    },
  });
}

/**
 * 相邻章节（前/后一章）工具的共享处理函数
 */
async function handleAdjacentChapterTool(
  args: Record<string, unknown>,
  bookId: string | undefined,
  onAction: ToolContext['onAction'],
  config: {
    direction: 'previous' | 'next';
    toolName: 'get_previous_chapter' | 'get_next_chapter';
    notFoundError: MessageKey;
    errorMessage: MessageKey;
  },
  language: AppLocale = 'zh-CN',
): Promise<string> {
  const parsedArgs = parseToolArgs<{
    chapter_id: string;
    include_memory?: boolean;
    summary_only?: boolean;
    limit?: number;
    offset?: number;
  }>(args);
  if (!bookId) {
    return toolErrorJson('BOOK_ID_REQUIRED', 'aiEntityFeedback.bookRequired');
  }
  const { chapter_id, include_memory = true, summary_only = false } = parsedArgs;
  if (!chapter_id) {
    return toolErrorJson('CHAPTER_ID_REQUIRED', 'aiEntityFeedback.chapterRequired');
  }
  const { limit, offset } = resolveChapterPaging(parsedArgs);

  try {
    const book = await BookService.getBookById(bookId);
    if (!book) {
      return toolErrorJson('BOOK_NOT_FOUND', 'aiEntityFeedback.bookMissing', {
        id: bookId,
      });
    }

    const adjacentInfo = getAdjacentChapter(book, chapter_id, config.direction);
    if (!adjacentInfo) {
      return toolErrorJson('ADJACENT_CHAPTER_NOT_FOUND', config.notFoundError);
    }

    const { chapter, volume } = adjacentInfo;
    const chapterTitle = getChapterDisplayTitle(chapter, undefined, language);

    emitAdjacentReadAction(onAction, chapter.id, chapterTitle, config.toolName);

    // 如果章节内容未加载，从 IndexedDB 加载（summary_only 模式跳过 content 读取）
    // 分页：与 get_chapter_info 一致，按 offset/limit 切片，防止超长章节塞爆工具结果
    let page: ReturnType<typeof paginateChapterParagraphs> | undefined;
    if (!summary_only) {
      await ensureChapterContentLoaded(chapter);
      page = paginateChapterParagraphs(
        chapter,
        offset,
        limit,
        chapter.content?.length || 0,
        language,
      );
    }

    const stats = countChapterTranslationStats(chapter, language);
    const relatedMemories = await fetchChapterRelatedMemories(
      bookId,
      chapter,
      include_memory,
      language,
    );

    return JSON.stringify(
      buildAdjacentChapterResponse(
        {
          chapter,
          volume,
          page,
          limit,
          stats,
          relatedMemories,
          includeMemory: include_memory,
        },
        language,
      ),
    );
  } catch (error) {
    return caughtToolErrorJson(error, 'ADJACENT_CHAPTER_FAILED', config.errorMessage);
  }
}

/**
 * 渲染相邻章节（前/后一章）工具的统一响应体。
 * page 存在时（非 summary_only）返回分页后的内容切片与分页元信息。
 */
function buildAdjacentChapterResponse(
  params: {
    chapter: Chapter;
    volume: VolumeLike | null | undefined;
    page: ReturnType<typeof paginateChapterParagraphs> | undefined;
    limit: number;
    stats: ChapterTranslationStats;
    relatedMemories: Array<{ id: string; summary: string }>;
    includeMemory: boolean;
  },
  language: AppLocale = 'zh-CN',
): Record<string, unknown> {
  return {
    success: true,
    chapter: {
      id: params.chapter.id,
      title: getChapterDisplayTitle(params.chapter, undefined, language),
      ...formatTitleFields(params.chapter.title, language),
      content: params.page?.chapterContent ?? '',
      ...params.stats,
      ...(params.page
        ? {
            pagination: {
              offset: params.page.effectiveOffset,
              limit: params.limit,
              returned: params.page.paragraphs.length,
              hasMore: params.page.hasMore,
              nextOffset: params.page.hasMore ? params.page.effectiveEnd : null,
            },
          }
        : {}),
      volume: formatVolumeResponse(params.volume ?? null, language),
    },
    ...(params.includeMemory && params.relatedMemories.length > 0
      ? { related_memories: params.relatedMemories }
      : {}),
  };
}

/**
 * 将单个卷映射为 list_chapters_by_volume 工具使用的结构（含章节列表与计数）
 */
function summarizeVolumeForChapterList(
  volume: Volume,
  language: AppLocale = 'zh-CN',
): {
  id: string;
  title_original: string;
  title_translation: string;
  chapters: Array<{ id: string; title_original: string; title_translation: string }>;
  chapterCount: number;
} {
  const chapters = (volume.chapters || []).map((chapter) => ({
    id: chapter.id,
    ...formatTitleFields(chapter.title, language),
  }));
  return {
    id: volume.id,
    ...formatTitleFields(volume.title, language),
    chapters,
    chapterCount: chapters.length,
  };
}

/**
 * 构造 list_chapters_by_volume 工具的响应体（按 volume_ids 过滤卷并汇总）
 */
function buildListChaptersByVolumeResponse(
  book: Novel,
  volume_ids: string[],
  language: AppLocale = 'zh-CN',
): {
  success: true;
  volumes: Array<{
    id: string;
    title_original: string;
    title_translation: string;
    chapters: Array<{ id: string; title_original: string; title_translation: string }>;
    chapterCount: number;
  }>;
  totalVolumes: number;
  totalChapters: number;
} {
  const volumes: Array<{
    id: string;
    title_original: string;
    title_translation: string;
    chapters: Array<{ id: string; title_original: string; title_translation: string }>;
    chapterCount: number;
  }> = [];
  if (book.volumes) {
    for (const volume of book.volumes) {
      if (volume_ids.includes(volume.id)) {
        volumes.push(summarizeVolumeForChapterList(volume, language));
      }
    }
  }
  return {
    success: true,
    volumes,
    totalVolumes: volumes.length,
    totalChapters: volumes.reduce((acc, v) => acc + v.chapterCount, 0),
  };
}

/**
 * 解析 get_chapter_info 的分页参数：limit 默认 30（裁剪到 1-200），offset 默认 0
 */
function resolveChapterPaging(parsedArgs: { limit?: number; offset?: number }): {
  limit: number;
  offset: number;
} {
  const rawLimit = typeof parsedArgs.limit === 'number' ? parsedArgs.limit : 30;
  const rawOffset = typeof parsedArgs.offset === 'number' ? parsedArgs.offset : 0;
  return {
    limit: Math.max(1, Math.min(200, Math.floor(rawLimit))),
    offset: Math.max(0, Math.floor(rawOffset)),
  };
}

/**
 * 构造 get_chapter_info 工具的响应体（章节元信息 + 分页段落 + 可选记忆）
 */
function buildGetChapterInfoResponse(
  params: {
    chapter: Chapter;
    chapterTitle: string;
    page: ReturnType<typeof paginateChapterParagraphs>;
    stats: ChapterTranslationStats;
    limit: number;
    volume: VolumeLike | null | undefined;
    relatedMemories: Array<{ id: string; summary: string }>;
    includeMemory: boolean;
  },
  language: AppLocale = 'zh-CN',
): Record<string, unknown> {
  const { chapter, chapterTitle, page, stats, limit, volume, relatedMemories, includeMemory } =
    params;
  return {
    success: true,
    chapter: {
      id: chapter.id,
      title: chapterTitle,
      ...formatTitleFields(chapter.title, language),
      content: page.chapterContent,
      ...stats,
      paragraphs: page.paragraphs,
      pagination: {
        offset: page.effectiveOffset,
        limit,
        returned: page.paragraphs.length,
        hasMore: page.hasMore,
        nextOffset: page.hasMore ? page.effectiveEnd : null,
      },
      volume: formatVolumeResponse(volume ?? null, language),
    },
    ...(includeMemory && relatedMemories.length > 0 ? { related_memories: relatedMemories } : {}),
  };
}

/**
 * 构造 update_book_info 操作回调的 data（仅包含实际提供的字段）
 */
function buildUpdateBookInfoActionData(plan: BookInfoPlan, bookId: string | undefined) {
  const { updates } = plan;
  const has = (field: BookInfoField) => plan.fields.includes(field);
  return {
    book_id: bookId,
    tool_name: 'update_book_info',
    ...(has('description') ? { description: updates.description } : {}),
    ...(has('tags') ? { tags: updates.tags } : {}),
    ...(has('author') ? { author: updates.author } : {}),
    ...(has('alternateTitles') ? { alternate_titles: updates.alternateTitles } : {}),
  };
}

/** 工具参数与执行语言在任何异步读取前统一捕获。 */
function bookToolInput<T>(args: Record<string, unknown>, context: ToolContext) {
  return {
    parsedArgs: parseToolArgs<T>(args),
    bookId: context.bookId,
    onAction: context.onAction,
    language: context.languages?.targetLanguage ?? 'zh-CN',
  };
}

function emitBookReadAction(
  onAction: ToolContext['onAction'],
  data: { book_id: string | undefined; tool_name: string; volume_ids?: string[] },
): void {
  onAction?.({ type: 'read', entity: 'book', data });
}

/** 移动章节失败原因对应的反馈；说明只返回给模型 */
function moveChaptersErrorJson(failure: MoveChaptersFailure): string {
  const id = failure.id ?? '';
  switch (failure.code) {
    case 'BOOK_NOT_FOUND':
      return toolErrorJson(failure.code, 'aiEntityFeedback.bookMissing', { id });
    case 'CHAPTER_NOT_FOUND':
      return toolErrorJson(failure.code, 'aiEntityFeedback.chapterMissing', { id });
    case 'CHAPTER_IDS_REQUIRED':
      return toolErrorJson(failure.code, 'aiBookFeedback.moveChapterIdsRequired');
    case 'DUPLICATE_CHAPTER':
      return toolErrorJson(failure.code, 'aiBookFeedback.moveDuplicateChapter', { id });
    case 'VOLUME_NOT_FOUND':
      return toolErrorJson(failure.code, 'aiBookFeedback.moveVolumeMissing', { id });
    case 'ANCHOR_NOT_FOUND':
      return toolErrorJson(failure.code, 'aiBookFeedback.moveAnchorMissing', { id });
    case 'ANCHOR_IS_MOVED':
      return toolErrorJson(failure.code, 'aiBookFeedback.moveAnchorIsMoved', { id });
    case 'TARGET_CONFLICT':
      return toolErrorJson(failure.code, 'aiBookFeedback.moveTargetConflict');
    default:
      return toolErrorJson(failure.code, 'aiBookFeedback.moveTargetRequired');
  }
}

export const bookTools: ToolDefinition[] = [
  {
    definition: toolDefinition('get_book_info', {
      type: 'object',
      properties: {
        include_memory: {
          type: 'boolean',
          description: describeTool('get_book_info.parameters.properties.include_memory'),
        },
      },
      required: [],
    }),
    handler: async (args, context: ToolContext) => {
      const { bookId, onAction, language, parsedArgs } = bookToolInput<{
        include_memory?: boolean;
      }>(args, context);

      const resolved = await resolveBookByIdOrError(bookId);
      if (resolved.kind === 'error') return resolved.json;
      const book = resolved.book;

      try {
        emitBookReadAction(onAction, { book_id: bookId, tool_name: 'get_book_info' });

        const info = buildGetBookInfoPayload(book, language);
        const { include_memory = true } = parsedArgs;
        const relatedMemories = await maybeFetchBookRelatedMemories(
          book,
          bookId,
          include_memory,
          language,
        );

        return JSON.stringify({
          success: true,
          book: info,
          ...(include_memory && relatedMemories.length > 0
            ? { related_memories: relatedMemories }
            : {}),
        });
      } catch (error) {
        return caughtToolErrorJson(error, 'BOOK_INFO_FAILED', 'aiBookFeedback.bookGetFailed');
      }
    },
  },
  {
    definition: toolDefinition('list_chapters', {
      type: 'object',
      properties: {
        limit: {
          type: 'number',
          description: describeTool('list_chapters.parameters.properties.limit'),
        },
        offset: {
          type: 'number',
          description: describeTool('list_chapters.parameters.properties.offset'),
        },
      },
      required: [],
    }),
    handler: async (args, context) => {
      const { bookId, onAction, language, parsedArgs } = bookToolInput<{
        limit?: number;
        offset?: number;
      }>(args, context);
      const { limit, offset = 0 } = parsedArgs;

      const resolved = await resolveBookByIdOrError(bookId);
      if (resolved.kind === 'error') return resolved.json;
      const book = resolved.book;

      try {
        // 报告读取操作
        if (onAction) {
          onAction({
            type: 'read',
            entity: 'chapter',
            data: {
              book_id: bookId,
              tool_name: 'list_chapters',
            },
          });
        }

        // 收集所有章节并应用分页
        const allChapters = flattenBookChaptersForList(book, language);
        const startIndex = offset && offset > 0 ? offset : 0;
        const endIndex = limit && limit > 0 ? startIndex + limit : undefined;
        const chapters = allChapters.slice(startIndex, endIndex);

        return JSON.stringify({
          success: true,
          chapters,
          totalCount: allChapters.length,
        });
      } catch (error) {
        return caughtToolErrorJson(
          error,
          'CHAPTER_LIST_FAILED',
          'aiBookFeedback.chapterListFailed',
        );
      }
    },
  },
  {
    definition: toolDefinition('list_chapters_by_volume', {
      type: 'object',
      properties: {
        volume_ids: {
          type: 'array',
          items: {
            type: 'string',
          },
          description: describeTool('list_chapters_by_volume.parameters.properties.volume_ids'),
        },
      },
      required: ['volume_ids'],
    }),
    handler: async (args, context) => {
      const { bookId, onAction, language, parsedArgs } = bookToolInput<{
        volume_ids: string[];
      }>(args, context);
      const { volume_ids } = parsedArgs;

      if (!volume_ids || !Array.isArray(volume_ids) || volume_ids.length === 0) {
        return toolErrorJson('VOLUME_IDS_REQUIRED', 'aiBookFeedback.volumeIdsRequired');
      }

      const resolved = await resolveBookByIdOrError(bookId);
      if (resolved.kind === 'error') return resolved.json;
      const book = resolved.book;

      try {
        // 报告读取操作
        emitBookReadAction(onAction, {
          book_id: bookId,
          tool_name: 'list_chapters_by_volume',
          volume_ids,
        });

        return JSON.stringify(buildListChaptersByVolumeResponse(book, volume_ids, language));
      } catch (error) {
        return caughtToolErrorJson(error, 'VOLUME_LIST_FAILED', 'aiBookFeedback.volumeListFailed');
      }
    },
  },
  {
    definition: toolDefinition('query_chapter', {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          description: describeTool('query_chapter.parameters.properties.query'),
        },
        limit: {
          type: 'number',
          description: describeTool('query_chapter.parameters.properties.limit'),
        },
      },
      required: ['query'],
    }),
    handler: async (args, context) => {
      const { bookId, onAction, language, parsedArgs } = bookToolInput<{
        query: string;
        limit?: number;
      }>(args, context);
      if (!bookId) {
        return toolErrorJson('BOOK_ID_REQUIRED', 'aiEntityFeedback.bookRequired');
      }
      const { query } = parsedArgs;
      if (!query || typeof query !== 'string' || !query.trim()) {
        return toolErrorJson('QUERY_REQUIRED', 'aiBookFeedback.queryRequired');
      }

      try {
        // 能不能用、条数上限（默认 5，最多 20）与查询都在基底，与外部 Agent 的 search_chapters 共用
        const availability = checkChapterSearchAvailability();
        if (!availability.available && availability.reason === 'not_ready') {
          return JSON.stringify({
            success: false,
            error_code: 'EMBEDDING_NOT_READY',
            error: translateText(AGENT_LOCALE, 'aiBookFeedback.embeddingNotReady'),
            service_status: availability.status,
          });
        }
        if (!availability.available) {
          return JSON.stringify({
            success: false,
            error_code: 'EMBEDDING_DISABLED',
            error: translateText(
              AGENT_LOCALE,
              availability.reason === 'mobile_device'
                ? 'aiBookFeedback.mobileDisabled'
                : 'aiBookFeedback.userDisabled',
            ),
            feature_disabled: true,
            reason: availability.reason,
          });
        }

        if (onAction) {
          onAction({
            type: 'search',
            entity: 'chapter',
            data: {
              book_id: bookId,
              tool_name: 'query_chapter',
              query,
            },
          });
        }

        const matches = await queryRelevantChapters(bookId, query, language, {
          limit: parsedArgs.limit,
        });

        return JSON.stringify({
          success: true,
          matches,
        });
      } catch (error) {
        return caughtToolErrorJson(error, 'CHAPTER_QUERY_FAILED', 'aiBookFeedback.queryFailed');
      }
    },
  },
  {
    definition: toolDefinition('get_chapter_info', {
      type: 'object',
      properties: {
        chapter_id: {
          type: 'string',
          description: describeTool('get_chapter_info.parameters.properties.chapter_id'),
        },
        limit: {
          type: 'number',
          description: describeTool('get_chapter_info.parameters.properties.limit'),
        },
        offset: {
          type: 'number',
          description: describeTool('get_chapter_info.parameters.properties.offset'),
        },
        include_memory: {
          type: 'boolean',
          description: describeTool('get_chapter_info.parameters.properties.include_memory'),
        },
      },
      required: ['chapter_id'],
    }),
    handler: async (args, context) => {
      const { bookId, onAction, language, parsedArgs } = bookToolInput<{
        chapter_id: string;
        limit?: number;
        offset?: number;
        include_memory?: boolean;
      }>(args, context);
      const { chapter_id, include_memory = true } = parsedArgs;
      const { limit, offset } = resolveChapterPaging(parsedArgs);
      if (!chapter_id) {
        return toolErrorJson('CHAPTER_ID_REQUIRED', 'aiEntityFeedback.chapterRequired');
      }

      const resolved = await resolveBookByIdOrError(bookId);
      if (resolved.kind === 'error') return resolved.json;
      const { book, bookId: resolvedBookId } = resolved;

      try {
        // 查找章节及其所属卷
        const located = ChapterService.findChapterById(book, chapter_id);
        if (!located) {
          return toolErrorJson('CHAPTER_NOT_FOUND', 'aiEntityFeedback.chapterMissing', {
            id: chapter_id,
          });
        }
        const { chapter, volume } = located;

        // 如果章节内容未加载，从 IndexedDB 加载
        await ensureChapterContentLoaded(chapter);

        const chapterTitle = getChapterDisplayTitle(chapter, undefined, language);

        // 报告读取操作
        if (onAction) {
          onAction({
            type: 'read',
            entity: 'chapter',
            data: {
              chapter_id,
              chapter_title: chapterTitle,
              tool_name: 'get_chapter_info',
            },
          });
        }
        const stats = countChapterTranslationStats(chapter, language);

        // 分页：根据 offset/limit 切片段落，避免一次性返回整章把 context 塞满
        const page = paginateChapterParagraphs(
          chapter,
          offset,
          limit,
          stats.paragraphCount,
          language,
        );

        // 搜索相关记忆（使用章节标题作为关键词）
        const relatedMemories = await fetchChapterRelatedMemories(
          resolvedBookId,
          chapter,
          include_memory,
          language,
        );

        return JSON.stringify(
          buildGetChapterInfoResponse(
            {
              chapter,
              chapterTitle,
              page,
              stats,
              limit,
              volume,
              relatedMemories,
              includeMemory: include_memory,
            },
            language,
          ),
        );
      } catch (error) {
        return caughtToolErrorJson(error, 'CHAPTER_INFO_FAILED', 'aiBookFeedback.chapterGetFailed');
      }
    },
  },
  buildAdjacentChapterTool({
    name: 'get_previous_chapter',
    direction: 'previous',
    notFoundError: 'aiBookFeedback.previousMissing',
    errorMessage: 'aiBookFeedback.previousFailed',
  }),
  buildAdjacentChapterTool({
    name: 'get_next_chapter',
    direction: 'next',
    notFoundError: 'aiBookFeedback.nextMissing',
    errorMessage: 'aiBookFeedback.nextFailed',
  }),
  {
    definition: toolDefinition('update_chapter_title', {
      type: 'object',
      properties: {
        chapter_id: {
          type: 'string',
          description: describeTool('update_chapter_title.parameters.properties.chapter_id'),
        },
        title_original: {
          type: 'string',
          description: describeTool('update_chapter_title.parameters.properties.title_original'),
        },
        title_translation: {
          type: 'string',
          description: describeTool('update_chapter_title.parameters.properties.title_translation'),
        },
      },
      required: ['chapter_id'],
    }),
    handler: async (args, { bookId, onAction, languages, aiModelId }) => {
      const language = languages?.targetLanguage ?? 'zh-CN';
      const parsedArgs = parseToolArgs<{
        chapter_id: string;
        title_original?: string;
        title_translation?: string;
      }>(args);
      if (!bookId) {
        return toolErrorJson('BOOK_ID_REQUIRED', 'aiEntityFeedback.bookRequired');
      }
      const { chapter_id, title_original, title_translation } = parsedArgs;
      if (!chapter_id) {
        return toolErrorJson('CHAPTER_ID_REQUIRED', 'aiEntityFeedback.chapterRequired');
      }
      if (title_original === undefined && title_translation === undefined) {
        return toolErrorJson('TITLE_FIELD_REQUIRED', 'aiBookFeedback.titleRequired');
      }

      try {
        const booksStore = useBooksStore();
        const book = booksStore.getBookById(bookId);
        if (!book) {
          return toolErrorJson('BOOK_NOT_FOUND', 'aiEntityFeedback.bookMissing', {
            id: bookId,
          });
        }

        // 查找章节
        const chapterInfo = ChapterService.findChapterById(book, chapter_id);
        if (!chapterInfo) {
          return toolErrorJson('CHAPTER_NOT_FOUND', 'aiEntityFeedback.chapterMissing', {
            id: chapter_id,
          });
        }

        const { chapter: existingChapter } = chapterInfo;
        const displayBook = { ...book, targetLanguage: language };
        const oldTitle = getChapterDisplayTitle(existingChapter, displayBook);
        // 标题的写入在基底（agent-base/book-info），与外部 Agent 的同名工具共用
        const { previous, current, chapter } = await updateChapterTitle(
          bookId,
          existingChapter,
          language,
          {
            ...(title_original !== undefined ? { original: title_original } : {}),
            ...(title_translation !== undefined ? { translation: title_translation } : {}),
          },
          aiModelId ? { aiModelId } : {},
        );
        const newTitle = getChapterDisplayTitle(chapter, displayBook);

        // 报告操作
        if (onAction) {
          onAction({
            type: 'update',
            entity: 'chapter',
            data: {
              chapter_id,
              chapter_title: newTitle,
              old_title: oldTitle,
              new_title: newTitle,
              tool_name: 'update_chapter_title',
            },
            previousData: {
              title_original: previous.original,
              title_translation: previous.translation,
            },
          });
        }

        return JSON.stringify({
          success: true,
          message: translateText(AGENT_LOCALE, 'aiBookFeedback.titleUpdated'),
          chapter_id,
          old_title: oldTitle,
          new_title: newTitle,
          old_title_original: previous.original,
          new_title_original: current.original,
          old_title_translation: previous.translation,
          new_title_translation: current.translation,
        });
      } catch (error) {
        return caughtToolErrorJson(
          error,
          'CHAPTER_TITLE_UPDATE_FAILED',
          'aiBookFeedback.titleUpdateFailed',
        );
      }
    },
  },
  {
    // 移动逻辑与外部 Agent 的同名工具共用 library-structure/move-chapters
    definition: toolDefinition('move_chapters', {
      type: 'object',
      properties: moveChaptersParameters((name) =>
        describeTool(`move_chapters.parameters.properties.${name}`),
      ),
      required: ['chapter_ids'],
    }),
    handler: async (args, { bookId, onAction, languages }) => {
      if (!bookId) return toolErrorJson('BOOK_ID_REQUIRED', 'aiEntityFeedback.bookRequired');
      try {
        const result = await moveChapters(bookId, readMoveChaptersRequest(parseToolArgs(args)));
        if (!result.ok) return moveChaptersErrorJson(result);

        const book = useBooksStore().getBookById(bookId);
        const displayBook = book
          ? { ...book, targetLanguage: languages?.targetLanguage ?? 'zh-CN' }
          : undefined;
        const titleOf = (chapterId: string): string => {
          const found = book ? ChapterService.findChapterById(book, chapterId) : null;
          return found ? getChapterDisplayTitle(found.chapter, displayBook) : chapterId;
        };
        const first = result.moved[0];
        if (onAction && first && !result.unchanged) {
          onAction({
            type: 'update',
            entity: 'chapter',
            data: {
              chapter_id: first.chapterId,
              chapter_title: titleOf(first.chapterId),
              tool_name: 'move_chapters',
            },
          });
        }
        return JSON.stringify({
          success: true,
          message: translateText(
            AGENT_LOCALE,
            result.unchanged ? 'aiBookFeedback.chaptersUnchanged' : 'aiBookFeedback.chaptersMoved',
            { count: result.moved.length },
          ),
          target_volume_id: result.targetVolumeId,
          created_volume: result.createdVolume,
          unchanged: result.unchanged,
          moved: result.moved.map((entry) => ({
            chapter_id: entry.chapterId,
            chapter_title: titleOf(entry.chapterId),
            from_volume_id: entry.fromVolumeId,
            to_volume_id: entry.toVolumeId,
            index: entry.index,
          })),
        });
      } catch (error) {
        return caughtToolErrorJson(error, 'CHAPTER_MOVE_FAILED', 'aiBookFeedback.moveFailed');
      }
    },
  },
  {
    definition: toolDefinition('update_book_info', {
      type: 'object',
      properties: {
        description: {
          type: 'string',
          description: describeTool('update_book_info.parameters.properties.description'),
        },
        tags: {
          type: 'array',
          items: {
            type: 'string',
          },
          description: describeTool('update_book_info.parameters.properties.tags'),
        },
        author: {
          type: 'string',
          description: describeTool('update_book_info.parameters.properties.author'),
        },
        alternate_titles: {
          type: 'array',
          items: {
            type: 'string',
          },
          description: describeTool('update_book_info.parameters.properties.alternate_titles'),
        },
      },
      required: [],
    }),
    handler: async (args, context: ToolContext) => {
      const { bookId, onAction, parsedArgs } = bookToolInput<{
        description?: string;
        tags?: string[];
        author?: string;
        alternate_titles?: string[];
      }>(args, context);

      // 字段的规范化与写入在基底（agent-base/book-info），与外部 Agent 的 update_book 共用
      const plan = planBookInfoUpdate({
        description: parsedArgs.description,
        tags: parsedArgs.tags,
        author: parsedArgs.author,
        alternateTitles: parsedArgs.alternate_titles,
      });

      // 检查是否至少提供了一个要更新的字段
      if (plan.fields.length === 0) {
        return toolErrorJson('BOOK_FIELDS_REQUIRED', 'aiBookFeedback.fieldsRequired');
      }

      const resolved = await resolveBookByIdOrError(bookId);
      if (resolved.kind === 'error') return resolved.json;
      const { book } = resolved;

      try {
        const { previous, book: updatedBook } = await saveBookInfo(book, plan);

        // 报告操作
        if (onAction) {
          onAction({
            type: 'update',
            entity: 'book',
            data: buildUpdateBookInfoActionData(plan, bookId),
            previousData: previous,
          });
        }

        return JSON.stringify({
          success: true,
          message: translateText(AGENT_LOCALE, 'aiBookFeedback.bookUpdated', {
            fields: collectUpdatedFieldLabels(plan).join('、'),
          }),
          book_id: bookId,
          book_title: updatedBook.title || book.title,
          updated_fields: buildBookInfoUpdatedFieldsDiff(plan, previous),
        });
      } catch (error) {
        return caughtToolErrorJson(error, 'BOOK_UPDATE_FAILED', 'aiBookFeedback.bookUpdateFailed');
      }
    },
  },
];
