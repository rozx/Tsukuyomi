import { refreshBookKeepingOpenChapter } from 'src/services/agent-base/book-access';
import { parseLimit } from 'src/services/agent-base/tool-args';
import { agentText } from 'src/i18n/translate';
import type { AgentMessageKey } from 'src/i18n/types';
import { AgentError, LocalizedError } from 'src/utils/localized-error';
import { toolErrorJson } from './tool-feedback';
import { toolDefinition } from 'src/services/agent-base/tool-descriptions';
import { describeTool } from 'src/services/agent-base/tool-descriptions';
import type { AppLocale } from 'src/models/locale';
import type { ParagraphTranslationEdit } from 'src/services/localization/paragraph-edit';
import { getLanguageTranslation, getNameTranslation } from 'src/services/localization/selection';
import { BookService } from 'src/services/book-service';
import { ChapterService, type ParagraphSearchResult } from 'src/services/chapter-service';
import { useBooksStore } from 'src/stores/books';
import { useAIModelsStore } from 'src/stores/ai-models';
import { getChapterDisplayTitle } from 'src/utils/novel-utils';
import { isEmptyParagraph, isEmptyOrSymbolOnly } from 'src/utils/text-utils';
import { UniqueIdGenerator } from 'src/utils/id-generator';
import {
  resolveChapterScope,
  searchBookParagraphs,
  type ParagraphSearchHit,
} from 'src/services/agent-base/paragraph-search';
import {
  applyTranslationReplacements,
  planTranslationReplacements,
} from 'src/services/agent-base/translation-replace';
import type { Translation, Chapter, Novel, Volume, Paragraph } from 'src/models/novel';
import type { ToolDefinition, ToolHandler, ActionInfo, ToolContext } from './types';
import { searchRelatedMemoriesHybrid } from './memory-helper';

/**
 * 从段落文本中提取关键词（用于记忆搜索）
 * 提取前几个有意义的词，跳过标点和助词
 * @param text 段落文本
 * @param maxLength 最大长度（默认 20 个字符）
 * @returns 关键词数组
 */
function extractKeywordsFromParagraph(text: string, maxLength: number = 20): string[] {
  if (!text || text.trim().length === 0) {
    return [];
  }

  // 关键词截取按 Unicode 码点及其组合符分组，不切断代理对或重音/浊音。
  const truncated = (text.trim().match(/\P{M}\p{M}*/gu) ?? []).slice(0, maxLength).join('');

  // 先按常见分隔符分割（如空格、标点等），然后再清理每个部分
  const parts = truncated.split(/[\s、。，．！？]+/).filter((p) => p.length > 0);

  if (parts.length === 0) {
    return [];
  }

  // 清理每个部分（移除残留的标点符号和空白字符）
  const cleanedParts = parts
    .map((p) => p.replace(/[、。，．！？\s]+/g, '').trim())
    .filter((p) => p.length > 0);

  if (cleanedParts.length === 0) {
    return [];
  }

  // 如果只有一个部分，直接返回
  if (cleanedParts.length === 1) {
    return [cleanedParts[0]!];
  }

  // 返回前几个部分（最多3个）
  return cleanedParts.slice(0, 3);
}

/**
 * 将段落索引转换为展示索引（从 1 开始）
 */
function toDisplayParagraphIndex(paragraphIndex: number): number {
  return paragraphIndex + 1;
}

/**
 * 工具处理器前置校验：bookId 非空 + 从 store 取书。
 * 用于 paragraph-tools 里近十个处理器共用的入口样板，失败时抛出错误。
 */
function resolveBookOrThrow(bookId: string | null | undefined): Novel {
  return resolveBookAndStoreOrThrow(bookId).book;
}

/**
 * 工具处理器前置校验，同时返回 booksStore 用于后续 updateBook。
 */
function resolveBookAndStoreOrThrow(bookId: string | null | undefined): {
  book: Novel;
  booksStore: ReturnType<typeof useBooksStore>;
} {
  if (!bookId) {
    throw new LocalizedError('BOOK_ID_REQUIRED', 'aiEntityFeedback.bookRequired', {});
  }
  const booksStore = useBooksStore();
  const book = booksStore.getBookById(bookId);
  if (!book) {
    throw new LocalizedError('BOOK_NOT_FOUND', 'aiEntityFeedback.bookMissing', { id: bookId });
  }
  return { book, booksStore };
}

/**
 * 异步定位段落位置，若找不到返回 JSON 错误字符串供调用方直接返回。
 * 用于「定位段落失败 → 统一错误响应」模式。
 */
async function findParagraphLocationOrErrorJson(
  book: Novel,
  paragraphId: string,
): Promise<{ kind: 'error'; json: string } | { kind: 'ok'; location: ParagraphLocation }> {
  const location = await ChapterService.findParagraphLocationAsync(book, paragraphId);
  if (!location) {
    return {
      kind: 'error',
      json: toolErrorJson('PARAGRAPH_NOT_FOUND', 'aiParagraphFeedback.paragraphMissing', {
        id: paragraphId,
      }),
    };
  }
  return { kind: 'ok', location };
}

/**
 * 一次性完成 "检查 paragraph_id + 取 book + 定位段落" 的前置样板。
 * 多个只读工具（get_paragraph_info / get_paragraph_position 等）共用。
 */
async function resolveBookAndParagraphOrError(
  bookId: string | null | undefined,
  paragraphId: string,
): Promise<
  { kind: 'error'; json: string } | { kind: 'ok'; book: Novel; location: ParagraphLocation }
> {
  if (!paragraphId) {
    throw new AgentError('PARAGRAPH_ID_REQUIRED', 'aiParagraphFeedback.paragraphRequired', {});
  }
  const book = resolveBookOrThrow(bookId);
  const locationResult = await findParagraphLocationOrErrorJson(book, paragraphId);
  if (locationResult.kind === 'error') return { kind: 'error', json: locationResult.json };
  return { kind: 'ok', book, location: locationResult.location };
}

/**
 * 构造只接受 `{ paragraph_id }` 的工具 JSON Schema，description 由调用方提供。
 * 用于 get_paragraph_info / get_paragraph_memory 等只读工具的参数声明。
 *
 * - `translationIdDescription` 不为空时追加 required `translation_id`
 * - `withIncludeMemory` 为 true 时追加可选 `include_memory: boolean`
 */
function buildParagraphIdSchema(
  translationIdDescription?: string,
  withIncludeMemory: boolean = false,
): {
  type: 'object';
  properties: Record<string, { type: string; description: string }>;
  required: string[];
} {
  const properties: Record<string, { type: string; description: string }> = {
    paragraph_id: {
      type: 'string',
      description: describeTool('get_paragraph_position.parameters.properties.paragraph_id'),
    },
  };
  const required = ['paragraph_id'];
  if (translationIdDescription) {
    properties.translation_id = { type: 'string', description: translationIdDescription };
    required.push('translation_id');
  }
  if (withIncludeMemory) {
    properties.include_memory = {
      type: 'boolean',
      description: describeTool('get_term.parameters.properties.include_memory'),
    };
  }
  return { type: 'object', properties, required };
}

/** findParagraphLocationAsync 的返回类型别名，便于 helper 复用 */
type ParagraphLocation = NonNullable<
  Awaited<ReturnType<typeof ChapterService.findParagraphLocationAsync>>
>;

/**
 * 从段落翻译数组中挑当前选中的翻译文本；缺失时回退到第一条、再回退到空串。
 */
function resolveSelectedTranslationText(
  paragraph: Paragraph,
  language: AppLocale = 'zh-CN',
): string {
  return getLanguageTranslation(paragraph, language)?.translation ?? '';
}

/**
 * 精简版的段落负载（只有 id / text / translation / paragraph_index），
 * 用于 get_paragraph_position 的 previous_paragraphs / next_paragraphs 等场景。
 */
function buildMinimalParagraphPayload(
  result: ParagraphSearchResult,
  language: AppLocale = 'zh-CN',
): {
  id: string;
  text: string;
  translation: string;
  paragraph_index: number;
} {
  return {
    id: result.paragraph.id,
    text: result.paragraph.text,
    translation: resolveSelectedTranslationText(result.paragraph, language),
    paragraph_index: toDisplayParagraphIndex(result.paragraphIndex),
  };
}

/**
 * 把 ParagraphSearchResult 映射为工具响应中统一的 paragraph 负载。
 * 用于 get_previous_paragraphs / get_next_paragraphs / find_paragraph_by_keywords /
 * search_paragraphs_by_regex 四处的 `paragraphs: validResults.map(...)` 样板。
 */
function buildParagraphPayload(
  result: ParagraphSearchResult,
  language: AppLocale = 'zh-CN',
): {
  id: string;
  text: string;
  translation: string;
  chapter: { id: string; title: string; title_translation: string };
  volume: { id: string; title: string; title_translation: string };
  paragraph_index: number;
  chapter_index: number;
  volume_index: number;
} {
  return {
    id: result.paragraph.id,
    text: result.paragraph.text,
    translation: resolveSelectedTranslationText(result.paragraph, language),
    chapter: {
      id: result.chapter.id,
      title:
        typeof result.chapter.title === 'string'
          ? result.chapter.title
          : result.chapter.title.original,
      title_translation:
        typeof result.chapter.title === 'string'
          ? ''
          : (getNameTranslation(result.chapter.title, language)?.translation ?? ''),
    },
    volume: {
      id: result.volume.id,
      title:
        typeof result.volume.title === 'string'
          ? result.volume.title
          : result.volume.title.original,
      title_translation:
        typeof result.volume.title === 'string'
          ? ''
          : (getNameTranslation(result.volume.title, language)?.translation ?? ''),
    },
    paragraph_index: toDisplayParagraphIndex(result.paragraphIndex),
    chapter_index: result.chapterIndex,
    volume_index: result.volumeIndex,
  };
}

/**
 * 从首个命中段落中提取关键词，搜索相关记忆；返回空数组表示无需附加。
 * 共用于 get_previous_paragraphs / get_next_paragraphs 等 tool 的 related_memories 分支。
 */
async function loadRelatedMemoriesFromFirstParagraph(
  bookId: string | null | undefined,
  includeMemory: boolean,
  firstParagraphText: string | undefined,
  language: AppLocale,
): Promise<Array<{ id: string; summary: string }>> {
  if (!includeMemory || !bookId || !firstParagraphText) {
    return [];
  }
  const keywords = extractKeywordsFromParagraph(firstParagraphText, 20);
  if (keywords.length === 0) return [];
  return searchRelatedMemoriesHybrid(bookId, [], keywords, 5, language);
}

/**
 * 将段落的 translations 映射为工具响应里统一的结构（含 aiModelName / isSelected）。
 */
function buildTranslationListPayload(
  paragraph: Paragraph,
  language: AppLocale = 'zh-CN',
): Array<{
  id: string;
  translation: string;
  aiModelId: string;
  aiModelName: string;
  isSelected: boolean;
}> {
  const aiModelsStore = useAIModelsStore();
  return (
    paragraph.translations
      ?.filter((value) => (value.language ?? 'zh-CN') === language)
      .map((t) => ({
        id: t.id,
        translation: t.translation,
        aiModelId: t.aiModelId,
        aiModelName:
          aiModelsStore.getModelById(t.aiModelId)?.name ||
          agentText('aiParagraphFeedback.unknownModel'),
        isSelected: t.id === getLanguageTranslation(paragraph, language)?.id,
      })) || []
  );
}

/**
 * 查找段落的 translationIndex，失败时返回 error JSON。
 * 供 update_translation / remove_translation 共用。
 */
function findTranslationIndexOrError(
  paragraph: ParagraphLocation['paragraph'],
  translationId: string,
  language: AppLocale,
): { kind: 'error'; json: string } | { kind: 'ok'; index: number; translation: Translation } {
  if (!paragraph.translations || paragraph.translations.length === 0) {
    return {
      kind: 'error',
      json: toolErrorJson('TRANSLATION_HISTORY_EMPTY', 'aiParagraphFeedback.historyEmpty'),
    };
  }
  const index = paragraph.translations.findIndex((t) => t.id === translationId);
  if (index === -1) {
    return {
      kind: 'error',
      json: toolErrorJson('TRANSLATION_NOT_FOUND', 'aiParagraphFeedback.translationMissing', {
        id: translationId,
      }),
    };
  }
  const translation = paragraph.translations[index];
  if (!translation) {
    return {
      kind: 'error',
      json: toolErrorJson('TRANSLATION_NOT_FOUND', 'aiParagraphFeedback.translationUnavailable'),
    };
  }
  if (language && (translation.language ?? 'zh-CN') !== language)
    throw new AgentError(
      'TRANSLATION_LANGUAGE_MISMATCH',
      'aiParagraphFeedback.languageMismatch',
      {},
    );
  return { kind: 'ok', index, translation };
}

/**
 * add_translation / update_translation 共用的前置：
 * 取书 + 定位段落 + 空段落拦截。成功时返回 book / booksStore / paragraph。
 */
async function resolveParagraphForWriteOrError(
  bookId: string | null | undefined,
  paragraphId: string,
  emptyParagraphError: AgentMessageKey,
): Promise<
  | { kind: 'error'; json: string }
  | {
      kind: 'ok';
      bookId: string;
      book: Novel;
      booksStore: ReturnType<typeof useBooksStore>;
      chapterId: string;
      paragraph: ParagraphLocation['paragraph'];
    }
> {
  const { book, booksStore } = resolveBookAndStoreOrThrow(bookId);
  const locationResult = await findParagraphLocationOrErrorJson(book, paragraphId);
  if (locationResult.kind === 'error') return { kind: 'error', json: locationResult.json };
  const { paragraph } = locationResult.location;
  if (isEmptyParagraph(paragraph.text)) {
    return {
      kind: 'error',
      json: toolErrorJson('PARAGRAPH_EMPTY', emptyParagraphError),
    };
  }
  return {
    kind: 'ok',
    bookId: bookId as string,
    book,
    booksStore,
    paragraph,
    chapterId: locationResult.location.chapter.id,
  };
}

/**
 * select_translation / remove_translation 共用的前置校验：
 * 校验输入、加载书和段落、验证 translations 非空，并返回已定位的 translation。
 * 返回 'error' 时调用方直接把 json 作为响应。
 */
async function resolveParagraphTranslationForUpdate(
  bookId: string | null | undefined,
  paragraphId: string,
  translationId: string,
): Promise<
  | { kind: 'error'; json: string }
  | {
      kind: 'ok';
      bookId: string;
      book: Novel;
      booksStore: ReturnType<typeof useBooksStore>;
      chapterId: string;
      paragraph: ParagraphLocation['paragraph'];
    }
> {
  if (!paragraphId || !translationId) {
    throw new AgentError(
      'TRANSLATION_IDS_REQUIRED',
      'aiParagraphFeedback.translationIdsRequired',
      {},
    );
  }
  const { book, booksStore } = resolveBookAndStoreOrThrow(bookId);
  const locationResult = await findParagraphLocationOrErrorJson(book, paragraphId);
  if (locationResult.kind === 'error') return { kind: 'error', json: locationResult.json };
  return {
    kind: 'ok',
    bookId: bookId as string,
    book,
    booksStore,
    paragraph: locationResult.location.paragraph,
    chapterId: locationResult.location.chapter.id,
  };
}

/**
 * get_paragraph_info / get_translation_history 等 `{ paragraph_id, include_memory? }` 只读工具
 * 的统一前置：解构参数 + resolveBookAndParagraphOrError。
 * 返回 { kind: 'error', json } 时调用方直接 return json。
 */
async function resolveParagraphIdReadArgs(
  args: unknown,
  bookId: string | null | undefined,
): Promise<
  | { kind: 'error'; json: string }
  | {
      kind: 'ok';
      paragraph_id: string;
      include_memory: boolean;
      book: Novel;
      location: ParagraphLocation;
    }
> {
  const { paragraph_id, include_memory = true } = args as {
    paragraph_id: string;
    include_memory?: boolean;
  };
  const resolved = await resolveBookAndParagraphOrError(bookId, paragraph_id);
  if (resolved.kind === 'error') return { kind: 'error', json: resolved.json };
  return {
    kind: 'ok',
    paragraph_id,
    include_memory,
    book: resolved.book,
    location: resolved.location,
  };
}

function paragraphReadHandler(
  handler: (
    readArgs: Extract<Awaited<ReturnType<typeof resolveParagraphIdReadArgs>>, { kind: 'ok' }>,
    context: ToolContext & { language: AppLocale },
  ) => Promise<string>,
): ToolDefinition['handler'] {
  return async (args, context) => {
    const languages = Object.freeze({
      uiLocale: context.languages?.uiLocale ?? 'zh-CN',
      targetLanguage: context.languages?.targetLanguage ?? 'zh-CN',
    });
    const capturedContext = {
      ...context,
      languages,
      language: languages.targetLanguage,
    };
    const readArgs = await resolveParagraphIdReadArgs(args, capturedContext.bookId);
    if (readArgs.kind === 'error') return readArgs.json;
    return handler(readArgs, capturedContext);
  };
}

/**
 * select_translation / remove_translation 等 `{ paragraph_id, translation_id }` 工具的
 * 统一前置：解构参数、走 resolveParagraphTranslationForUpdate、再把常用字段摊开返回。
 * 返回 { kind: 'error', json } 时调用方直接 return json。
 */
async function resolveTranslationIdToolArgs(
  args: unknown,
  bookId: string | null | undefined,
): Promise<
  | { kind: 'error'; json: string }
  | {
      kind: 'ok';
      paragraph_id: string;
      translation_id: string;
      book: Novel;
      booksStore: ReturnType<typeof useBooksStore>;
      paragraph: ParagraphLocation['paragraph'];
      resolvedBookId: string;
      chapterId: string;
    }
> {
  const { paragraph_id, translation_id } = args as {
    paragraph_id: string;
    translation_id: string;
  };
  const resolved = await resolveParagraphTranslationForUpdate(bookId, paragraph_id, translation_id);
  if (resolved.kind === 'error') return { kind: 'error', json: resolved.json };
  return {
    kind: 'ok',
    paragraph_id,
    translation_id,
    book: resolved.book,
    booksStore: resolved.booksStore,
    paragraph: resolved.paragraph,
    resolvedBookId: resolved.bookId,
    chapterId: resolved.chapterId,
  };
}

/**
 * get_previous_paragraphs / get_next_paragraphs 的共享 handler 工厂。
 * 两者除「段落获取方向」和 tool_name 外完全一致。
 */
function paragraphSearchResponse(
  results: ParagraphSearchResult[],
  language: AppLocale,
  includeMemory: boolean,
  relatedMemories: Array<{ id: string; summary: string }>,
): string {
  return JSON.stringify({
    success: true,
    paragraphs: results.map((result) => buildParagraphPayload(result, language)),
    count: results.length,
    ...(includeMemory && relatedMemories.length > 0 ? { related_memories: relatedMemories } : {}),
  });
}

function emitParagraphReadAction(
  onAction: ToolContext['onAction'],
  toolName: string,
  data: Record<string, string>,
): void {
  onAction?.({ type: 'read', entity: 'paragraph', data: { tool_name: toolName, ...data } });
}

/** 搜索范围：给了 chapter_id 就只搜该章节（章节不存在时范围为空，没有命中），否则全书 */
function resolveSearchChapters(book: Novel, chapterId: string | undefined): Chapter[] {
  const scope = resolveChapterScope(book, chapterId ? { chapterId } : {});
  return scope.ok ? scope.chapters : [];
}

/** 段落数量上限：取整，不是有效数字时按默认的 1 条 */
function normalizeMaxParagraphs(value: unknown): number {
  const count = Number(value);
  return Number.isFinite(count) ? Math.max(0, Math.trunc(count)) : 1;
}

/** 给基底的搜索命中补上卷章位置，供统一的段落负载使用 */
function toParagraphSearchResults(
  book: Novel,
  hits: readonly ParagraphSearchHit[],
): ParagraphSearchResult[] {
  const locations = new Map<
    string,
    { volume: Volume; volumeIndex: number; chapterIndex: number }
  >();
  (book.volumes ?? []).forEach((volume, volumeIndex) =>
    (volume.chapters ?? []).forEach((chapter, chapterIndex) =>
      locations.set(chapter.id, { volume, volumeIndex, chapterIndex }),
    ),
  );
  return hits.flatMap((hit) => {
    const location = locations.get(hit.chapter.id);
    return location
      ? [{ paragraph: hit.paragraph, paragraphIndex: hit.index, chapter: hit.chapter, ...location }]
      : [];
  });
}

function buildDirectionalParagraphsHandler(
  toolName: 'get_previous_paragraphs' | 'get_next_paragraphs',
  fetchResults: (
    book: Novel,
    paragraphId: string,
    count: number,
  ) => Promise<ParagraphSearchResult[]>,
): ToolHandler {
  return async (args, { bookId, onAction, languages }) => {
    const language = languages?.targetLanguage ?? 'zh-CN';
    const {
      paragraph_id,
      count = 3,
      include_memory = true,
    } = args as {
      paragraph_id: string;
      count?: number;
      include_memory?: boolean;
    };
    if (!paragraph_id) {
      throw new AgentError('PARAGRAPH_ID_REQUIRED', 'aiParagraphFeedback.paragraphRequired', {});
    }

    const book = resolveBookOrThrow(bookId);

    emitParagraphReadAction(onAction, toolName, { paragraph_id });

    const results = await fetchResults(book, paragraph_id, count);
    const validResults = results.filter((result) => !isEmptyOrSymbolOnly(result.paragraph.text));

    const relatedMemories = await loadRelatedMemoriesFromFirstParagraph(
      bookId,
      include_memory,
      validResults[0]?.paragraph?.text,
      language,
    );

    return paragraphSearchResponse(validResults, language, include_memory, relatedMemories);
  };
}

/**
 * add_translation 的模型 ID 解析：优先用显式参数，其次沿用已有翻译模型，最后回退默认模型
 * （兜底默认模型尊重本书 taskModelOverrides 覆盖）
 */
function resolveModelIdForAddTranslation(
  paragraph: ParagraphLocation['paragraph'],
  aiModelId: string | undefined,
  aiModelsStore: ReturnType<typeof useAIModelsStore>,
  book: Novel,
): { kind: 'ok'; modelId: string } | { kind: 'error'; json: string } {
  if (aiModelId) return { kind: 'ok', modelId: aiModelId };
  const existingModelId = paragraph.translations?.[0]?.aiModelId;
  if (existingModelId) return { kind: 'ok', modelId: existingModelId };
  const defaultModel = aiModelsStore.getModelForTask('translation', book);
  if (!defaultModel) {
    return {
      kind: 'error',
      json: toolErrorJson('AI_MODEL_REQUIRED', 'aiParagraphFeedback.modelRequired'),
    };
  }
  return { kind: 'ok', modelId: defaultModel.id };
}

/**
 * add_translation 添加后设置 selectedTranslationId：set_as_selected 时直接选中新翻译，
 * 否则若原本无选中且存在翻译则自动选中第一条；若原选中翻译已被 5 条上限逐出
 * （selectedTranslationId 悬空），则改选新添加的翻译，避免选中 ID 指向不存在的翻译。
 */
async function persistParagraphEdit(
  bookId: string,
  chapterId: string,
  language: AppLocale,
  edit: ParagraphTranslationEdit,
): Promise<ParagraphLocation['paragraph']> {
  const saved = await BookService.editParagraphTranslations(bookId, chapterId, language, [edit]);
  await refreshBookKeepingOpenChapter(bookId);
  return saved.content.find((paragraph) => paragraph.id === edit.paragraphId)!;
}

export const paragraphTools: ToolDefinition[] = [
  {
    definition: toolDefinition('get_paragraph_position', {
      type: 'object',
      properties: {
        paragraph_id: {
          type: 'string',
          description: describeTool('get_paragraph_position.parameters.properties.paragraph_id'),
        },
        include_previous: {
          type: 'boolean',
          description: describeTool(
            'get_paragraph_position.parameters.properties.include_previous',
          ),
        },
        include_next: {
          type: 'boolean',
          description: describeTool('get_paragraph_position.parameters.properties.include_next'),
        },
        previous_count: {
          type: 'number',
          description: describeTool('get_paragraph_position.parameters.properties.previous_count'),
        },
        next_count: {
          type: 'number',
          description: describeTool('get_paragraph_position.parameters.properties.next_count'),
        },
      },
      required: ['paragraph_id'],
    }),
    handler: async (args, { bookId, onAction, chunkBoundaries: _chunkBoundaries, languages }) => {
      const language = languages?.targetLanguage ?? 'zh-CN';
      const {
        paragraph_id,
        include_previous = false,
        include_next = false,
        previous_count = 3,
        next_count = 3,
      } = args as {
        paragraph_id: string;
        include_previous?: boolean;
        include_next?: boolean;
        previous_count?: number;
        next_count?: number;
      };

      // 检查段落是否在块边界内 (Removed restriction to allow context view)
      // if (!isParagraphInChunk(paragraph_id, chunkBoundaries)) {
      //   return getOutOfBoundsError(chunkBoundaries);
      // }

      const resolved = await resolveBookAndParagraphOrError(bookId, paragraph_id);
      if (resolved.kind === 'error') return resolved.json;
      const book = resolved.book;
      const {
        paragraph,
        chapter,
        paragraphIndex,
        chapterIndex: _chapterIndex,
        volume: _volume,
        volumeIndex: _volumeIndex,
      } = resolved.location;

      // 报告读取操作
      if (onAction) {
        onAction({
          type: 'read',
          entity: 'paragraph',
          data: {
            paragraph_id,
            chapter_id: chapter.id,
            tool_name: 'get_paragraph_position',
          },
        });
      }

      // 计算章节中段落的总数
      const totalParagraphs = chapter.content?.length || 0;

      const displayParagraphIndex = toDisplayParagraphIndex(paragraphIndex);

      // 构建响应
      const response: {
        success: true;
        paragraph_id: string;
        chapter_id: string;
        chapter_title: string;
        paragraph_index: number;
        total_paragraphs: number;
        progress_percentage: number;
        previous_paragraphs?: Array<{
          id: string;
          text: string;
          translation: string;
          paragraph_index: number;
        }>;
        next_paragraphs?: Array<{
          id: string;
          text: string;
          translation: string;
          paragraph_index: number;
        }>;
      } = {
        success: true,
        paragraph_id: paragraph.id,
        chapter_id: chapter.id,
        chapter_title: getChapterDisplayTitle(chapter, undefined, language),
        paragraph_index: displayParagraphIndex,
        total_paragraphs: totalParagraphs,
        progress_percentage:
          totalParagraphs > 0 ? Math.round((displayParagraphIndex / totalParagraphs) * 100) : 0,
      };

      // 可选：获取前 x 个段落（受块边界限制）
      if (include_previous) {
        const previousResults = await ChapterService.getPreviousParagraphsAsync(
          book,
          paragraph_id,
          previous_count,
        );
        // 过滤掉空段落或仅包含符号的段落
        const validPreviousResults = previousResults.filter(
          (result) => !isEmptyOrSymbolOnly(result.paragraph.text),
        );
        // 移除块边界过滤
        // validPreviousResults = filterResultsByChunkBoundary(validPreviousResults, chunkBoundaries);
        response.previous_paragraphs = validPreviousResults.map((result) =>
          buildMinimalParagraphPayload(result, language),
        );
      }

      // 可选：获取后 x 个段落（受块边界限制）
      if (include_next) {
        const nextResults = await ChapterService.getNextParagraphsAsync(
          book,
          paragraph_id,
          next_count,
        );
        // 过滤掉空段落或仅包含符号的段落
        const validNextResults = nextResults.filter(
          (result) => !isEmptyOrSymbolOnly(result.paragraph.text),
        );
        // 移除块边界过滤
        // validNextResults = filterResultsByChunkBoundary(validNextResults, chunkBoundaries);
        response.next_paragraphs = validNextResults.map((result) =>
          buildMinimalParagraphPayload(result, language),
        );
      }

      return JSON.stringify(response);
    },
  },
  {
    definition: toolDefinition('get_paragraph_info', buildParagraphIdSchema(undefined, true)),
    handler: paragraphReadHandler(async (readArgs, { bookId, onAction, language }) => {
      const { paragraph_id, include_memory, location } = readArgs;
      const { paragraph, chapter, volume } = location;
      const chapterTitle = getChapterDisplayTitle(chapter, undefined, language);

      // 报告读取操作
      if (onAction) {
        onAction({
          type: 'read',
          entity: 'paragraph',
          data: {
            paragraph_id,
            chapter_id: chapter.id,
            chapter_title: chapterTitle,
            tool_name: 'get_paragraph_info',
          },
        });
      }

      // 构建翻译信息（包含 aiModelId）
      const translations = buildTranslationListPayload(paragraph, language);

      // 搜索相关记忆（从段落文本中提取关键词）
      const relatedMemories = await loadRelatedMemoriesFromFirstParagraph(
        bookId,
        include_memory,
        paragraph.text,
        language,
      );

      return JSON.stringify({
        success: true,
        paragraph: {
          id: paragraph.id,
          text: paragraph.text,
          selectedTranslationId: getLanguageTranslation(paragraph, language)?.id ?? '',
          translations,
          chapter: {
            id: chapter.id,
            title: chapterTitle,
            title_original:
              typeof chapter.title === 'string' ? chapter.title : chapter.title.original,
            title_translation:
              typeof chapter.title === 'string'
                ? ''
                : (getNameTranslation(chapter.title, language)?.translation ?? ''),
          },
          volume: volume
            ? {
                id: volume.id,
                title:
                  typeof volume.title === 'string' ? volume.title : volume.title.original || '',
                title_translation:
                  typeof volume.title === 'string'
                    ? ''
                    : (getNameTranslation(volume.title, language)?.translation ?? ''),
              }
            : null,
          paragraphIndex: toDisplayParagraphIndex(location.paragraphIndex),
          chapterIndex: location.chapterIndex,
          volumeIndex: location.volumeIndex,
        },
        ...(include_memory && relatedMemories.length > 0
          ? { related_memories: relatedMemories }
          : {}),
      });
    }),
  },
  {
    definition: toolDefinition('get_previous_paragraphs', {
      type: 'object',
      properties: {
        paragraph_id: {
          type: 'string',
          description: describeTool('get_previous_paragraphs.parameters.properties.paragraph_id'),
        },
        count: {
          type: 'number',
          description: describeTool('get_previous_paragraphs.parameters.properties.count'),
        },
        include_memory: {
          type: 'boolean',
          description: describeTool('get_previous_paragraphs.parameters.properties.include_memory'),
        },
      },
      required: ['paragraph_id'],
    }),
    handler: buildDirectionalParagraphsHandler(
      'get_previous_paragraphs',
      (book, paragraphId, count) =>
        ChapterService.getPreviousParagraphsAsync(book, paragraphId, count),
    ),
  },
  {
    definition: toolDefinition('get_next_paragraphs', {
      type: 'object',
      properties: {
        paragraph_id: {
          type: 'string',
          description: describeTool('get_next_paragraphs.parameters.properties.paragraph_id'),
        },
        count: {
          type: 'number',
          description: describeTool('get_next_paragraphs.parameters.properties.count'),
        },
        include_memory: {
          type: 'boolean',
          description: describeTool('get_next_paragraphs.parameters.properties.include_memory'),
        },
      },
      required: ['paragraph_id'],
    }),
    handler: buildDirectionalParagraphsHandler('get_next_paragraphs', (book, paragraphId, count) =>
      ChapterService.getNextParagraphsAsync(book, paragraphId, count),
    ),
  },
  {
    definition: toolDefinition('find_paragraph_by_keywords', {
      type: 'object',
      properties: {
        keywords: {
          type: 'array',
          items: {
            type: 'string',
          },
          description: describeTool('find_paragraph_by_keywords.parameters.properties.keywords'),
        },
        translation_keywords: {
          type: 'array',
          items: {
            type: 'string',
          },
          description: describeTool(
            'find_paragraph_by_keywords.parameters.properties.translation_keywords',
          ),
        },
        chapter_id: {
          type: 'string',
          description: describeTool('find_paragraph_by_keywords.parameters.properties.chapter_id'),
        },
        max_paragraphs: {
          type: 'number',
          description: describeTool(
            'find_paragraph_by_keywords.parameters.properties.max_paragraphs',
          ),
        },
        only_with_translation: {
          type: 'boolean',
          description: describeTool(
            'find_paragraph_by_keywords.parameters.properties.only_with_translation',
          ),
        },
        include_memory: {
          type: 'boolean',
          description: describeTool(
            'find_paragraph_by_keywords.parameters.properties.include_memory',
          ),
        },
      },
      required: [],
    }),
    handler: async (args, { bookId, onAction, languages }) => {
      const language = languages?.targetLanguage ?? 'zh-CN';
      const {
        keywords,
        translation_keywords,
        chapter_id,
        max_paragraphs = 1,
        only_with_translation = false,
        include_memory = true,
      } = args as {
        keywords?: string[];
        translation_keywords?: string[];
        chapter_id?: string;
        max_paragraphs?: number;
        only_with_translation?: boolean;
        include_memory?: boolean;
      };

      // 校验并规范化关键词
      const { validKeywords, validTranslationKeywords } = normalizeFindKeywords(
        keywords,
        translation_keywords,
      );

      const book = resolveBookOrThrow(bookId);

      // 报告读取操作
      if (onAction) {
        onAction({
          type: 'read',
          entity: 'paragraph',
          data: {
            tool_name: 'find_paragraph_by_keywords',
            keywords: validKeywords.length > 0 ? validKeywords : undefined,
            translation_keywords:
              validTranslationKeywords.length > 0 ? validTranslationKeywords : undefined,
            ...(chapter_id ? { chapter_id } : {}),
          } as ActionInfo['data'],
        });
      }

      // 只给了译文关键词而书里没有卷时，直接说明（沿用既有响应）
      if (!book.volumes && validKeywords.length === 0) {
        return JSON.stringify({
          success: true,
          message: agentText('aiParagraphFeedback.noVolumes'),
          paragraphs: [],
          count: 0,
        });
      }

      // 搜索本身与外部 Agent 的工具共用基底的 searchBookParagraphs，这里只决定选项：
      // 给了原文关键词时在原文里找（译文关键词作为附加条件），优先用全文索引；
      // 只给译文关键词时在当前选用的译文里按阅读顺序扫描。只有符号的段落不算。
      const outcome = await searchBookParagraphs(
        resolveSearchChapters(book, chapter_id),
        language,
        validKeywords.length > 0
          ? {
              match: { kind: 'keywords', keywords: validKeywords },
              searchIn: 'original',
              translationKeywords: validTranslationKeywords,
              translatedOnly: only_with_translation,
              skipSymbolOnly: true,
              limit: normalizeMaxParagraphs(max_paragraphs),
              engine: { kind: 'index', book },
            }
          : {
              match: { kind: 'keywords', keywords: validTranslationKeywords },
              searchIn: 'translation',
              skipSymbolOnly: true,
              limit: normalizeMaxParagraphs(max_paragraphs),
              engine: { kind: 'scan' },
            },
      );
      const validResults = toParagraphSearchResults(book, outcome.hits);

      // 搜索相关记忆（使用提供的 keywords 或 translation_keywords）
      const relatedMemories = await lookupRelatedMemoriesForFind({
        language,
        bookId,
        include_memory,
        validKeywords,
        validTranslationKeywords,
      });

      return paragraphSearchResponse(validResults, language, include_memory, relatedMemories);
    },
  },
  {
    definition: toolDefinition('search_paragraphs_by_regex', {
      type: 'object',
      properties: {
        regex_pattern: {
          type: 'string',
          description: describeTool(
            'search_paragraphs_by_regex.parameters.properties.regex_pattern',
          ),
        },
        chapter_id: {
          type: 'string',
          description: describeTool('search_paragraphs_by_regex.parameters.properties.chapter_id'),
        },
        max_paragraphs: {
          type: 'number',
          description: describeTool(
            'search_paragraphs_by_regex.parameters.properties.max_paragraphs',
          ),
        },
        only_with_translation: {
          type: 'boolean',
          description: describeTool(
            'search_paragraphs_by_regex.parameters.properties.only_with_translation',
          ),
        },
        search_in_translation: {
          type: 'boolean',
          description: describeTool(
            'search_paragraphs_by_regex.parameters.properties.search_in_translation',
          ),
        },
      },
      required: ['regex_pattern'],
    }),
    handler: async (args, { bookId, onAction, languages }) => {
      const language = languages?.targetLanguage ?? 'zh-CN';
      const {
        regex_pattern,
        chapter_id,
        max_paragraphs = 1,
        only_with_translation = false,
        search_in_translation = false,
      } = args as {
        regex_pattern: string;
        chapter_id?: string;
        max_paragraphs?: number;
        only_with_translation?: boolean;
        search_in_translation?: boolean;
      };
      if (
        !regex_pattern ||
        typeof regex_pattern !== 'string' ||
        regex_pattern.trim().length === 0
      ) {
        throw new AgentError('PARAGRAPH_REGEX_REQUIRED', 'aiParagraphFeedback.regexRequired', {});
      }

      const book = resolveBookOrThrow(bookId);
      const trimmedPattern = regex_pattern.trim();

      // 搜索本身与外部 Agent 的工具共用基底的 searchBookParagraphs：正则的安全校验、
      // 在隔离 Worker 里带超时执行都在基底。这个工具区分大小写，只有符号的段落不算。
      let results: ParagraphSearchResult[];
      try {
        const outcome = await searchBookParagraphs(
          resolveSearchChapters(book, chapter_id),
          language,
          {
            match: { kind: 'regex', pattern: trimmedPattern, caseSensitive: true },
            searchIn: search_in_translation ? 'translation' : 'original',
            translatedOnly: only_with_translation,
            skipSymbolOnly: true,
            limit: parseLimit(normalizeMaxParagraphs(max_paragraphs), 1, 200),
            engine: { kind: 'scan' },
          },
        );
        results = toParagraphSearchResults(book, outcome.hits);
      } catch (error) {
        // 正则写错、可能卡死、执行超时或 Worker 不可用：返回结构化错误而不是空结果
        return toolErrorJson('PARAGRAPH_REGEX_INVALID', 'aiParagraphFeedback.regexInvalid', {
          detail: error instanceof Error ? error.message : String(error),
        });
      }

      // 报告读取操作
      emitParagraphReadAction(onAction, 'search_paragraphs_by_regex', {
        regex_pattern: trimmedPattern,
        ...(chapter_id ? { chapter_id } : {}),
      });

      return JSON.stringify({
        success: true,
        paragraphs: results.map((result) => buildParagraphPayload(result, language)),
        count: results.length,
        regex_pattern: trimmedPattern,
        search_in_translation,
      });
    },
  },
  {
    definition: toolDefinition('get_translation_history', buildParagraphIdSchema(undefined, true)),
    handler: paragraphReadHandler(async (readArgs, { bookId, onAction, language }) => {
      const { paragraph_id, include_memory } = readArgs;
      const { paragraph } = readArgs.location;

      // 报告读取操作
      if (onAction) {
        onAction({
          type: 'read',
          entity: 'paragraph',
          data: {
            paragraph_id,
            tool_name: 'get_translation_history',
          },
        });
      }

      // 构建完整的翻译历史信息（叠加 index / isLatest）
      const translationsBase = buildTranslationListPayload(paragraph, language);
      const total = translationsBase.length;
      const translationHistory = translationsBase.map((t, index) => ({
        ...t,
        index: index + 1, // 从1开始的索引
        isLatest: index === total - 1, // 是否是最新的翻译
      }));

      // 搜索相关记忆（从段落文本中提取关键词）
      const relatedMemories = await loadRelatedMemoriesFromFirstParagraph(
        bookId,
        include_memory,
        paragraph.text,
        language,
      );

      return JSON.stringify({
        success: true,
        paragraph_id: paragraph.id,
        paragraph_text: paragraph.text,
        selected_translation_id: getLanguageTranslation(paragraph, language)?.id ?? '',
        translation_history: translationHistory,
        total_count: translationHistory.length,
        ...(include_memory && relatedMemories.length > 0
          ? { related_memories: relatedMemories }
          : {}),
      });
    }),
  },
  {
    definition: toolDefinition('update_translation', {
      type: 'object',
      properties: {
        paragraph_id: {
          type: 'string',
          description: describeTool('update_translation.parameters.properties.paragraph_id'),
        },
        translation_id: {
          type: 'string',
          description: describeTool('update_translation.parameters.properties.translation_id'),
        },
        new_translation: {
          type: 'string',
          description: describeTool('update_translation.parameters.properties.new_translation'),
        },
      },
      required: ['paragraph_id', 'translation_id', 'new_translation'],
    }),
    handler: async (args, { bookId, onAction, languages }) => {
      const language = languages?.targetLanguage ?? 'zh-CN';
      const { paragraph_id, translation_id, new_translation } = args as {
        paragraph_id: string;
        translation_id: string;
        new_translation: string;
      };
      if (!paragraph_id || !translation_id || !new_translation) {
        throw new AgentError(
          'TRANSLATION_UPDATE_REQUIRED',
          'aiParagraphFeedback.updateRequired',
          {},
        );
      }

      const resolved = await resolveParagraphForWriteOrError(
        bookId,
        paragraph_id,
        'aiParagraphFeedback.emptyUpdate',
      );
      if (resolved.kind === 'error') return resolved.json;
      const { paragraph, chapterId, bookId: resolvedBookId } = resolved;

      // 查找要更新的翻译
      const tRes = findTranslationIndexOrError(paragraph, translation_id, language);
      if (tRes.kind === 'error') return tRes.json;
      const translationToUpdate = tRes.translation;

      // 保存原始翻译用于撤销
      const originalTranslation = { ...translationToUpdate };

      await persistParagraphEdit(resolvedBookId, chapterId, language, {
        type: 'update',
        paragraphId: paragraph_id,
        originalText: paragraph.text,
        translationId: translation_id,
        text: new_translation,
      });

      // 报告操作
      if (onAction) {
        onAction({
          type: 'update',
          entity: 'translation',
          data: {
            paragraph_id,
            chapter_id: chapterId,
            original_text: paragraph.text,
            translation_id,
            old_translation: originalTranslation.translation,
            new_translation: new_translation,
          },
          previousData: originalTranslation,
        });
      }

      return JSON.stringify({
        success: true,
        message: agentText('aiParagraphFeedback.updated'),
        paragraph_id,
        translation_id,
        old_translation: originalTranslation.translation,
        new_translation: new_translation,
      });
    },
  },
  {
    definition: toolDefinition(
      'select_translation',
      buildParagraphIdSchema(
        describeTool('select_translation.parameters.properties.translation_id'),
      ),
    ),
    // fallow-ignore-next-line code-duplication
    handler: async (args, { bookId, onAction, languages }) => {
      const language = languages?.targetLanguage ?? 'zh-CN';
      const resolvedArgs = await resolveTranslationIdToolArgs(args, bookId);
      if (resolvedArgs.kind === 'error') return resolvedArgs.json;
      const { paragraph_id, translation_id, chapterId, paragraph, resolvedBookId } = resolvedArgs;

      // 验证翻译ID是否存在（校验通过后才上报 action，无效 ID 不产生任何操作记录）
      const tRes = findTranslationIndexOrError(paragraph, translation_id, language);
      if (tRes.kind === 'error') return tRes.json;
      const translation = tRes.translation;

      // 保存原始选中的翻译ID
      const originalSelectedId = getLanguageTranslation(paragraph, language)?.id ?? '';

      await persistParagraphEdit(resolvedBookId, chapterId, language, {
        type: 'select',
        paragraphId: paragraph_id,
        originalText: paragraph.text,
        translationId: translation_id,
      });

      // 报告更新操作（选择翻译会写入 DB，属于更新而非读取），携带原选中 ID 便于回溯
      if (onAction) {
        onAction({
          type: 'update',
          entity: 'translation',
          data: {
            paragraph_id,
            translation_id,
            tool_name: 'select_translation',
          },
          previousData: { selectedTranslationId: originalSelectedId },
        });
      }

      return JSON.stringify({
        success: true,
        message: agentText('aiParagraphFeedback.selected'),
        paragraph_id,
        translation_id,
        previous_selected_id: originalSelectedId || null,
        selected_translation: translation.translation,
      });
    },
  },
  {
    definition: toolDefinition('add_translation', {
      type: 'object',
      properties: {
        paragraph_id: {
          type: 'string',
          description: describeTool('add_translation.parameters.properties.paragraph_id'),
        },
        translation: {
          type: 'string',
          description: describeTool('add_translation.parameters.properties.translation'),
        },
        ai_model_id: {
          type: 'string',
          description: describeTool('add_translation.parameters.properties.ai_model_id'),
        },
        set_as_selected: {
          type: 'boolean',
          description: describeTool('add_translation.parameters.properties.set_as_selected'),
        },
      },
      required: ['paragraph_id', 'translation'],
    }),
    handler: async (args, { bookId, onAction, languages }) => {
      const language = languages?.targetLanguage ?? 'zh-CN';
      const {
        paragraph_id,
        translation,
        ai_model_id,
        set_as_selected = true,
      } = args as {
        paragraph_id: string;
        translation: string;
        ai_model_id?: string;
        set_as_selected?: boolean;
      };
      if (!paragraph_id || !translation) {
        throw new AgentError(
          'TRANSLATION_TEXT_REQUIRED',
          'aiParagraphFeedback.translationTextRequired',
          {},
        );
      }

      const resolved = await resolveParagraphForWriteOrError(
        bookId,
        paragraph_id,
        'aiParagraphFeedback.emptyAdd',
      );
      if (resolved.kind === 'error') return resolved.json;
      const { book, paragraph, chapterId, bookId: resolvedBookId } = resolved;
      const aiModelsStore = useAIModelsStore();

      // 确定使用的 AI 模型 ID
      const modelRes = resolveModelIdForAddTranslation(paragraph, ai_model_id, aiModelsStore, book);
      if (modelRes.kind === 'error') return modelRes.json;
      const modelId = modelRes.modelId;

      // 验证模型是否存在
      const model = aiModelsStore.getModelById(modelId);
      if (!model) {
        return toolErrorJson('AI_MODEL_NOT_FOUND', 'aiParagraphFeedback.modelMissing', {
          id: modelId,
        });
      }

      // 创建新的翻译对象（原样保存，不进行任何处理）
      // 缩进过滤会在显示和导出时应用
      const existingTranslations = paragraph.translations || [];
      const existingTranslationIds = existingTranslations.map((t) => t.id);
      const idGenerator = new UniqueIdGenerator(existingTranslationIds);
      const newTranslation: Translation = {
        id: idGenerator.generate(),
        translation: translation,
        aiModelId: modelId,
        language,
      };

      const saved = await persistParagraphEdit(resolvedBookId, chapterId, language, {
        type: 'append',
        paragraphId: paragraph_id,
        originalText: paragraph.text,
        translation: newTranslation,
        selectNew: set_as_selected,
      });
      const selected = getLanguageTranslation(saved, language);
      const savedTranslation = saved.translations.find(
        (value) => value.language === language && value.translation === newTranslation.translation,
      )!;

      // 报告操作
      if (onAction) {
        onAction({
          type: 'create',
          entity: 'translation',
          data: {
            paragraph_id,
            translation_id: savedTranslation.id,
            old_translation: '',
            new_translation: newTranslation.translation,
          },
        });
      }

      return JSON.stringify({
        success: true,
        message: agentText('aiParagraphFeedback.added'),
        paragraph_id,
        translation_id: savedTranslation.id,
        translation: newTranslation.translation,
        ai_model_id: modelId,
        ai_model_name: model.name,
        is_selected: selected?.id === savedTranslation.id,
        total_translations: saved.translations.filter((value) => value.language === language)
          .length,
      });
    },
  },
  {
    definition: toolDefinition(
      'remove_translation',
      buildParagraphIdSchema(
        describeTool('remove_translation.parameters.properties.translation_id'),
      ),
    ),
    // fallow-ignore-next-line code-duplication
    handler: async (args, { bookId, onAction, languages }) => {
      const language = languages?.targetLanguage ?? 'zh-CN';
      const resolvedArgs = await resolveTranslationIdToolArgs(args, bookId);
      if (resolvedArgs.kind === 'error') return resolvedArgs.json;
      const { paragraph_id, translation_id, chapterId, paragraph, resolvedBookId } = resolvedArgs;

      // 验证翻译是否存在
      const tRes = findTranslationIndexOrError(paragraph, translation_id, language);
      if (tRes.kind === 'error') return tRes.json;
      const translationToDelete = tRes.translation;

      const wasSelected = getLanguageTranslation(paragraph, language)?.id === translation_id;
      const saved = await persistParagraphEdit(resolvedBookId, chapterId, language, {
        type: 'remove',
        paragraphId: paragraph_id,
        originalText: paragraph.text,
        translationId: translation_id,
      });

      // 报告操作
      if (onAction) {
        onAction({
          type: 'delete',
          entity: 'translation',
          data: {
            paragraph_id,
            translation_id,
            old_translation: translationToDelete.translation,
            new_translation: '',
          },
        });
      }

      return JSON.stringify({
        success: true,
        message: agentText('aiParagraphFeedback.removed'),
        paragraph_id,
        translation_id,
        deleted_translation: translationToDelete.translation,
        was_selected: wasSelected,
        new_selected_id: getLanguageTranslation(saved, language)?.id ?? null,
        remaining_translations: saved.translations.filter((value) => value.language === language)
          .length,
      });
    },
  },
  {
    definition: toolDefinition('batch_replace_translations', {
      type: 'object',
      properties: {
        keywords: {
          type: 'array',
          items: {
            type: 'string',
          },
          description: describeTool('batch_replace_translations.parameters.properties.keywords'),
        },
        original_keywords: {
          type: 'array',
          items: {
            type: 'string',
          },
          description: describeTool(
            'batch_replace_translations.parameters.properties.original_keywords',
          ),
        },
        replacement_text: {
          type: 'string',
          description: describeTool(
            'batch_replace_translations.parameters.properties.replacement_text',
          ),
        },
        chapter_id: {
          type: 'string',
          description: describeTool('batch_replace_translations.parameters.properties.chapter_id'),
        },
        replace_all_translations: {
          type: 'boolean',
          description: describeTool(
            'batch_replace_translations.parameters.properties.replace_all_translations',
          ),
        },
        max_replacements: {
          type: 'number',
          description: describeTool(
            'batch_replace_translations.parameters.properties.max_replacements',
          ),
        },
      },
      required: ['replacement_text'],
    }),
    handler: async (args, { bookId, onAction, languages }) => {
      const language = languages?.targetLanguage ?? 'zh-CN';
      const {
        keywords,
        original_keywords,
        replacement_text,
        chapter_id,
        replace_all_translations: _legacyReplaceAll = false,
        max_replacements = 100,
      } = args as {
        keywords?: string[];
        original_keywords?: string[];
        replacement_text: string;
        chapter_id?: string;
        replace_all_translations?: boolean;
        max_replacements?: number;
      };
      if (!replacement_text || typeof replacement_text !== 'string') {
        throw new AgentError('REPLACEMENT_REQUIRED', 'aiParagraphFeedback.replaceRequired', {});
      }

      // 验证并规范化输入的关键词数组
      const { validKeywords, validOriginalKeywords } = normalizeReplaceKeywords(
        keywords,
        original_keywords,
      );

      const { book, booksStore } = resolveBookAndStoreOrThrow(bookId);
      const replace_all_translations = false;
      const resolvedBookId = bookId as string;

      // 注意：不在这里发送 read action，批量替换完成后会发送一个汇总的 update action

      const emptyReplaceResponse = (message: string): string =>
        JSON.stringify({
          success: true,
          message,
          replaced_count: 0,
          keywords: validKeywords.length > 0 ? validKeywords : undefined,
          original_keywords: validOriginalKeywords.length > 0 ? validOriginalKeywords : undefined,
        });

      // 如果提供了 chapter_id，只处理该章节；找不到时提前返回
      const scope = resolveChapterScope(book, chapter_id ? { chapterId: chapter_id } : {});
      if (!scope.ok) {
        return emptyReplaceResponse(agentText('aiParagraphFeedback.chapterNotFound'));
      }
      if (!book.volumes) {
        return emptyReplaceResponse(agentText('aiParagraphFeedback.noVolumes'));
      }

      // 找出要改的段落与写入都在基底（与外部 Agent 的工具共用），这里只决定选项：
      // 整词匹配、不区分大小写；给了译文关键词就替换它，只给原文关键词时在译文里找同样的写法；
      // 原文关键词同时作为「只动哪些段落」的条件。
      const replacement = replacement_text.trim();
      const plan = await planTranslationReplacements(scope.chapters, language, {
        find: validKeywords.length > 0 ? validKeywords : validOriginalKeywords,
        replaceWith: replacement,
        match: 'wholeWord',
        caseSensitive: false,
        ...(validOriginalKeywords.length > 0
          ? { originalFilter: { keywords: validOriginalKeywords, match: 'wholeWord' } }
          : {}),
        max: normalizeMaxReplacements(max_replacements),
      });
      const planned = plan.ok ? plan.planned : [];
      if (planned.length === 0) {
        return emptyReplaceResponse(agentText('aiParagraphFeedback.noMatches'));
      }

      // 就地修改当前选用的版本；写入时校验段落选用的仍是这个版本
      await applyTranslationReplacements(resolvedBookId, language, planned, {
        mode: 'overwrite',
        guardSelection: true,
      });
      await refreshBookKeepingOpenChapter(resolvedBookId);

      const replacedParagraphs: ReplacedParagraphRecord[] = planned.map((item) => ({
        paragraph_id: item.paragraph.id,
        chapter_id: item.chapterId,
        original_text: item.paragraph.text,
        old_selected_translation_id: item.selected.id,
        old_translations: [{ ...item.selected }],
      }));

      // 报告批量替换操作（单个汇总 action，而不是每个替换一个）
      if (onAction) {
        emitReplaceAction({
          onAction,
          replacedParagraphs,
          validKeywords,
          validOriginalKeywords,
          replacementText: replacement,
          replaceAllTranslations: replace_all_translations,
        });
      }

      return JSON.stringify({
        success: true,
        message: agentText('aiParagraphFeedback.replaced', {
          count: replacedParagraphs.length,
        }),
        replaced_count: replacedParagraphs.length,
        keywords: validKeywords.length > 0 ? validKeywords : undefined,
        original_keywords: validOriginalKeywords.length > 0 ? validOriginalKeywords : undefined,
        replacement_text: replacement,
        replace_all_translations,
        replaced_paragraphs: replacedParagraphs.map((p) => ({
          paragraph_id: p.paragraph_id,
          chapter_id: p.chapter_id,
          translation_count: p.old_translations.length,
        })),
      });
    },
  },
];

/**
 * 过滤字符串数组中的空值 / 非字符串值，返回 trim 后非空的项
 */
function filterValidKeywords(input: unknown): string[] {
  if (!input || !Array.isArray(input)) return [];
  return input.filter((k): k is string => !!k && typeof k === 'string' && k.trim().length > 0);
}

/**
 * 校验 find_paragraph_by_keywords 的关键词参数
 */
function normalizeFindKeywords(
  keywords: unknown,
  translationKeywords: unknown,
): { validKeywords: string[]; validTranslationKeywords: string[] } {
  const hasKeywords = Array.isArray(keywords) && keywords.length > 0;
  const hasTranslation = Array.isArray(translationKeywords) && translationKeywords.length > 0;
  if (!hasKeywords && !hasTranslation) {
    throw new AgentError(
      'PARAGRAPH_KEYWORDS_REQUIRED',
      'aiParagraphFeedback.findKeywordsRequired',
      {},
    );
  }
  const validKeywords = filterValidKeywords(keywords);
  const validTranslationKeywords = filterValidKeywords(translationKeywords);
  if (validKeywords.length === 0 && validTranslationKeywords.length === 0) {
    throw new AgentError('KEYWORDS_REQUIRED', 'aiParagraphFeedback.validKeywordsRequired', {});
  }
  return { validKeywords, validTranslationKeywords };
}

/**
 * find_paragraph_by_keywords 的相关记忆查询
 */
async function lookupRelatedMemoriesForFind(params: {
  language: AppLocale;
  bookId: string | undefined;
  include_memory: boolean;
  validKeywords: string[];
  validTranslationKeywords: string[];
}): Promise<Array<{ id: string; summary: string }>> {
  const { language, bookId, include_memory, validKeywords, validTranslationKeywords } = params;
  if (!include_memory || !bookId) return [];
  const searchKeywords: string[] = [...validKeywords, ...validTranslationKeywords];
  if (searchKeywords.length === 0) return [];
  return searchRelatedMemoriesHybrid(bookId, [], searchKeywords, 5, language);
}

/**
 * 验证 batch_replace_translations 关键词参数并返回规范化结果
 */
function normalizeReplaceKeywords(
  keywords: unknown,
  originalKeywords: unknown,
): { validKeywords: string[]; validOriginalKeywords: string[] } {
  const hasKeywords = Array.isArray(keywords) && keywords.length > 0;
  const hasOriginal = Array.isArray(originalKeywords) && originalKeywords.length > 0;
  if (!hasKeywords && !hasOriginal) {
    throw new AgentError(
      'REPLACEMENT_KEYWORDS_REQUIRED',
      'aiParagraphFeedback.replaceKeywordsRequired',
      {},
    );
  }
  const validKeywords = filterValidKeywords(keywords);
  const validOriginalKeywords = filterValidKeywords(originalKeywords);
  if (validKeywords.length === 0 && validOriginalKeywords.length === 0) {
    throw new AgentError('KEYWORDS_REQUIRED', 'aiParagraphFeedback.validKeywordsRequired', {});
  }
  return { validKeywords, validOriginalKeywords };
}

/** 替换数量上限：取整，不是有效数字时按默认的 100 段 */
function normalizeMaxReplacements(value: unknown): number {
  const count = Number(value);
  return Number.isFinite(count) ? Math.max(0, Math.trunc(count)) : 100;
}

/** 一段替换的记录：响应与撤销（previousData）都从它取 */
interface ReplacedParagraphRecord {
  original_text: string;
  paragraph_id: string;
  chapter_id: string;
  old_selected_translation_id: string;
  old_translations: Translation[];
}

/**
 * 发送批量替换的汇总 action（包括撤销所需的 previousData）
 */
function emitReplaceAction(params: {
  onAction: (action: ActionInfo) => void;
  replacedParagraphs: ReplacedParagraphRecord[];
  validKeywords: string[];
  validOriginalKeywords: string[];
  replacementText: string;
  replaceAllTranslations: boolean;
}): void {
  const totalTranslationCount = params.replacedParagraphs.reduce(
    (sum, p) => sum + p.old_translations.length,
    0,
  );
  params.onAction({
    type: 'update',
    entity: 'translation',
    data: {
      tool_name: 'batch_replace_translations',
      replaced_paragraph_count: params.replacedParagraphs.length,
      replaced_translation_count: totalTranslationCount,
      ...(params.validKeywords.length > 0 ? { keywords: params.validKeywords } : {}),
      ...(params.validOriginalKeywords.length > 0
        ? { original_keywords: params.validOriginalKeywords }
        : {}),
      replacement_text: params.replacementText.trim(),
      replace_all_translations: params.replaceAllTranslations,
    } as ActionInfo['data'],
    previousData: {
      replaced_paragraphs: params.replacedParagraphs.map((p) => ({
        paragraph_id: p.paragraph_id,
        chapter_id: p.chapter_id,
        original_text: p.original_text,
        old_selected_translation_id: p.old_selected_translation_id,
        old_translations: p.old_translations,
      })),
    },
  });
}
