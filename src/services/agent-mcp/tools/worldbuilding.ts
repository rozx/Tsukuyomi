import { normalizeTextList } from 'src/services/agent-base/book-info';
import { withBuiltinGuidance } from './shared-descriptions';
import type { AppLocale } from 'src/models/locale';
import {
  deleteEntity,
  searchEntities,
  writeEntity,
  type EntityByKind,
  type EntityKind,
  type EntityWriteIssue,
} from 'src/services/agent-base/entities';
import {
  getDataManagementRules,
  getMemoryWorkflowRules,
} from 'src/services/agent-base/guide/rules';
import {
  planInstructionsUpdate,
  readInstructions,
  saveInstructions,
  type InstructionMode,
  type InstructionTask,
} from 'src/services/agent-base/special-instructions';
import {
  deleteMemory,
  listMemories,
  saveMemory,
  searchMemories,
} from 'src/services/agent-base/memories';
import { describeTool, stringToolParameter } from 'src/services/agent-base/tool-descriptions';
import { agentMcpError, type AgentMcpExecutionContext, type AgentMcpToolSpec } from '../types';
import {
  formatCharacterSummary,
  formatTermSummary,
  FUZZY_PROPERTY,
  resolveBookFromArgs,
} from './helpers';
import {
  paginate,
  parseLimit,
  parseNonNegativeInt,
  readTrimmedString,
} from 'src/services/agent-base/tool-args';
import { findChapterInBook } from 'src/services/agent-base/book-access';

interface UpsertItemResult {
  id?: string;
  name: string;
  action: 'created' | 'updated' | 'failed';
  error?: string;
}

/** 基底校验 / 查找没通过时给外部 Agent 的说明 */
function upsertIssueMessage(issue: EntityWriteIssue, id: string): string {
  switch (issue) {
    case 'TARGET_REQUIRED':
      return 'Give id or name to identify the entry.';
    case 'ID_NOT_FOUND':
      return `No entry with id ${id}. Omit id to update by name or create a new entry.`;
    case 'NAME_AMBIGUOUS':
      return 'Several entries share this name: give the id of the one to update.';
    case 'CREATE_FIELDS_REQUIRED':
      return 'No existing entry matched: both name and translation are required to create one.';
    case 'NAME_BLANK':
      return 'name must not be blank: omit it to keep the stored name.';
    case 'TRANSLATION_BLANK':
      return 'translation must not be only whitespace: omit it to keep the stored translation.';
    case 'SEX_INVALID':
      return 'sex must be "male", "female" or "other".';
    case 'ALIAS_INVALID':
      return 'aliases and append_aliases must be arrays of { name, translation } with non-empty name and translation.';
    case 'WRITE_REJECTED':
      return 'The entry could not be read back after saving.';
  }
}

/**
 * 新增或按补丁更新一个术语 / 角色。校验、查找与写入都在基底（agent-base/entities），
 * 与站内的 create_* / update_* 工具共用；这里只把参数名对应过去、把结果写成逐项报告。
 * 空字符串的译名按省略处理：清空译名没有意义，误传时也不会把译名抹掉。
 */
async function upsertItem(
  kind: EntityKind,
  bookId: string,
  language: AppLocale,
  item: unknown,
): Promise<UpsertItemResult> {
  if (!item || typeof item !== 'object') {
    return { name: '', action: 'failed', error: 'Item must be an object.' };
  }
  const rec = item as Record<string, unknown>;
  const id = readTrimmedString(rec.id);
  const name = readTrimmedString(rec.name);
  try {
    const result = await writeEntity(
      kind,
      bookId,
      language,
      {
        id,
        input: {
          name: rec.name,
          translation: rec.translation,
          description: rec.description,
          sex: rec.sex,
          speakingStyle: rec.speaking_style,
          aliases: rec.aliases,
          appendAliases: rec.append_aliases,
        },
      },
      { mode: 'upsert', emptyTranslation: 'keep' },
    );
    if (!result.ok) {
      return { name, action: 'failed', error: upsertIssueMessage(result.issue, id) };
    }
    return { id: result.entity.id, name: result.entity.name, action: result.action };
  } catch (error) {
    // 存储层的拒绝（重名、与术语 / 角色冲突等）
    return {
      name,
      action: 'failed',
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

/** upsert_terms / upsert_characters 共用的补丁语义说明 */
const UPSERT_PATCH_NOTE =
  'Updates are patches: fields you omit keep their stored values, so to change one field send only the id (or exact name) and that field; an empty string clears description or speaking_style. Creating a new entry needs both name and translation.';

/** 参数名与书籍 / 章节上的字段 */
const INSTRUCTION_ARG_FIELDS = [
  ['translation_instructions', 'translation'],
  ['polish_instructions', 'polish'],
  ['proofreading_instructions', 'proofreading'],
] as const satisfies ReadonlyArray<readonly [string, InstructionTask]>;

/** 不传 mode 时整体替换（与加入 mode 之前的行为一致）；不认识的值返回 null */
function parseInstructionMode(raw: unknown): InstructionMode | null {
  if (raw === undefined) return 'replace';
  return raw === 'append' || raw === 'replace' ? raw : null;
}

/** 参数里给出的各类指令（参数名 → 任务） */
function readInstructionArgs(args: Record<string, unknown>) {
  const fields: Partial<Record<InstructionTask, string>> = {};
  for (const [argKey, task] of INSTRUCTION_ARG_FIELDS) {
    const value = args[argKey];
    if (typeof value === 'string') fields[task] = value;
  }
  return fields;
}

/** 按参数名给出各类指令的全文 */
function formatInstructions(values: Partial<Record<InstructionTask, string>>) {
  const out: Record<string, string> = {};
  for (const [argKey, task] of INSTRUCTION_ARG_FIELDS) {
    const value = values[task];
    if (value !== undefined) out[argKey] = value;
  }
  return out;
}

async function executeUpsertBatch(
  args: Record<string, unknown>,
  ctx: AgentMcpExecutionContext,
  arrayKey: 'terms' | 'characters',
  kind: EntityKind,
) {
  const resolved = resolveBookFromArgs(args, ctx);
  if (!resolved.ok) return resolved.error;
  const items = args[arrayKey];
  if (!Array.isArray(items) || items.length === 0) {
    return agentMcpError('INVALID_ARGS', `${arrayKey} must be a non-empty array.`);
  }
  const results: UpsertItemResult[] = [];
  for (const item of items as unknown[]) {
    results.push(await upsertItem(kind, resolved.book.id, resolved.targetLanguage, item));
  }
  return { book_id: resolved.book.id, results };
}

interface DeleteItemResult {
  id: string;
  name?: string;
  action: 'deleted' | 'not_found' | 'failed';
  error?: string;
}

/**
 * 按 ID 批量删除：逐项删除，找不到或删除失败的逐项报告，不影响其余项。
 * remove 返回删掉的条目的显示名；返回 null 表示不存在。
 */
async function executeDeleteBatch(
  args: Record<string, unknown>,
  ctx: AgentMcpExecutionContext,
  idsKey: 'term_ids' | 'character_ids' | 'memory_ids',
  remove: (bookId: string, id: string) => Promise<string | null>,
) {
  const resolved = resolveBookFromArgs(args, ctx);
  if (!resolved.ok) return resolved.error;
  const ids = normalizeTextList(args[idsKey]);
  if (ids.length === 0) {
    return agentMcpError('INVALID_ARGS', `${idsKey} must be a non-empty array of IDs.`);
  }

  const bookId = resolved.book.id;
  const results: DeleteItemResult[] = [];
  for (const id of ids) {
    try {
      const name = await remove(bookId, id);
      results.push(name === null ? { id, action: 'not_found' } : { id, name, action: 'deleted' });
    } catch (error) {
      results.push({
        id,
        action: 'failed',
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  return {
    book_id: bookId,
    deleted_count: results.filter((item) => item.action === 'deleted').length,
    results,
  };
}

/** 删除一个术语 / 角色（查找与删除在基底），返回它的名称 */
async function removeEntity(kind: EntityKind, bookId: string, id: string) {
  const result = await deleteEntity(kind, bookId, id);
  return result.ok ? result.previous.name : null;
}

function deleteIdsSchema(idsKey: string, noun: string) {
  return {
    type: 'object' as const,
    properties: {
      book_id: { type: 'string', description: 'Target book ID (optional if a book is open).' },
      [idsKey]: {
        type: 'array',
        items: { type: 'string' },
        description: `IDs of the ${noun} to delete.`,
      },
    },
    required: [idsKey],
  };
}

/** 设定很多的书一次列出全部会很大：支持分页，精简输出只保留翻译时认名字需要的字段 */
const LIST_PAGING_PROPERTIES = {
  fuzzy: FUZZY_PROPERTY,
  limit: {
    type: 'number',
    description: 'Maximum entries to return (default: all, max 500).',
  },
  offset: {
    type: 'number',
    description: 'Number of entries to skip; pass next_offset from the previous call.',
  },
  compact: {
    type: 'boolean',
    description:
      'Return only id, name, translation (and aliases for characters), without descriptions. Use for large books.',
  },
};

/**
 * 列出或按关键词筛选术语 / 角色。匹配规则在基底（searchEntities），与站内的
 * get_* / search_*_by_keywords 共用；这里只负责分页与输出格式。
 */
function executeListEntity<K extends EntityKind, T extends object>(
  args: Record<string, unknown>,
  ctx: AgentMcpExecutionContext,
  kind: K,
  resultKey: 'terms' | 'characters',
  compactKeys: ReadonlyArray<keyof T>,
  format: (entity: EntityByKind[K], language: AppLocale) => T,
) {
  const resolved = resolveBookFromArgs(args, ctx);
  if (!resolved.ok) return resolved.error;
  const { book, targetLanguage } = resolved;
  const entities = ((kind === 'term' ? book.terminologies : book.characterSettings) ??
    []) as EntityByKind[K][];
  const matched = searchEntities(kind, entities, [readTrimmedString(args.keyword)], {
    language: targetLanguage,
    fuzzy: args.fuzzy === true,
  });
  const { page, ...paging } = paginate(matched, args, { defaultLimit: null, maxLimit: 500 });
  const formatted = page.map((entity) => format(entity, targetLanguage));
  const entries =
    args.compact === true
      ? formatted.map((item) => Object.fromEntries(compactKeys.map((key) => [key, item[key]])))
      : formatted;
  return {
    book_id: book.id,
    target_language: targetLanguage,
    ...paging,
    [resultKey]: entries,
  };
}

export const agentMcpWorldbuildingTools: AgentMcpToolSpec[] = [
  {
    name: 'list_terms',
    description:
      'List or keyword-filter terminology entries for a book. For books with many entries, use limit/offset and compact=true.',
    category: 'worldbuilding',
    permission: 'read_only',
    readOnlyHint: true,
    requiresBookStore: true,
    inputSchema: {
      type: 'object',
      properties: {
        book_id: { type: 'string', description: 'Target book ID (optional if a book is open).' },
        keyword: {
          type: 'string',
          description: 'Optional case-insensitive filter on name/translation/description.',
        },
        ...LIST_PAGING_PROPERTIES,
      },
    },
    execute: (args, ctx) =>
      executeListEntity(
        args,
        ctx,
        'term',
        'terms',
        ['id', 'name', 'translation'],
        formatTermSummary,
      ),
  },
  {
    name: 'upsert_terms',
    // 何时该建术语、每个术语只留一个译名等要求，取自站内 create_term 的同一份说明
    description: withBuiltinGuidance(
      'upsert_terms',
      `Batch-create or idempotently update terminology entries (matched by id or exact name). ${UPSERT_PATCH_NOTE}`,
    ),
    category: 'worldbuilding',
    permission: 'translate_and_edit',
    readOnlyHint: false,
    requiresBookStore: true,
    serializeWritesPerBook: true,
    inputSchema: {
      type: 'object',
      properties: {
        book_id: { type: 'string', description: 'Target book ID (optional if a book is open).' },
        terms: {
          type: 'array',
          description:
            'Terminology items to create or update. Give id or name; omitted fields are kept.',
          items: {
            type: 'object',
            properties: {
              id: { type: 'string', description: 'Existing term ID (omit to match by name).' },
              name: stringToolParameter('create_term.parameters.properties.name'),
              translation: stringToolParameter('create_term.parameters.properties.translation'),
              description: stringToolParameter('create_term.parameters.properties.description'),
            },
          },
        },
      },
      required: ['terms'],
    },
    execute: (args, ctx) => executeUpsertBatch(args, ctx, 'terms', 'term'),
  },
  {
    name: 'list_characters',
    description:
      'List or keyword-filter character settings (including aliases and speaking style) for a book. For books with many entries, use limit/offset and compact=true.',
    category: 'worldbuilding',
    permission: 'read_only',
    readOnlyHint: true,
    requiresBookStore: true,
    inputSchema: {
      type: 'object',
      properties: {
        book_id: { type: 'string', description: 'Target book ID (optional if a book is open).' },
        keyword: {
          type: 'string',
          description: 'Optional case-insensitive filter on name/translation/alias.',
        },
        ...LIST_PAGING_PROPERTIES,
      },
    },
    execute: (args, ctx) =>
      executeListEntity(
        args,
        ctx,
        'character',
        'characters',
        ['id', 'name', 'translation', 'aliases'],
        formatCharacterSummary,
      ),
  },
  {
    name: 'upsert_characters',
    // 术语与角色如何分工、全名与别名怎么放等要求，取自站内的数据管理规则
    description: `Batch-create or idempotently update character settings (matched by id or exact name). ${UPSERT_PATCH_NOTE} aliases replaces the whole alias list; append_aliases adds aliases (or retranslates one with the same name) and keeps the rest. ${getDataManagementRules('external')}`,
    category: 'worldbuilding',
    permission: 'translate_and_edit',
    readOnlyHint: false,
    requiresBookStore: true,
    serializeWritesPerBook: true,
    inputSchema: {
      type: 'object',
      properties: {
        book_id: { type: 'string', description: 'Target book ID (optional if a book is open).' },
        characters: {
          type: 'array',
          description:
            'Character items to create or update. Give id or name; omitted fields are kept.',
          items: {
            type: 'object',
            properties: {
              id: { type: 'string', description: 'Existing character ID (omit to match by name).' },
              name: stringToolParameter('create_character.parameters.properties.name'),
              translation: stringToolParameter(
                'create_character.parameters.properties.translation',
              ),
              sex: {
                type: 'string',
                enum: ['male', 'female', 'other'],
                description: describeTool('create_character.parameters.properties.sex'),
              },
              description: stringToolParameter(
                'create_character.parameters.properties.description',
              ),
              speaking_style: stringToolParameter(
                'create_character.parameters.properties.speaking_style',
              ),
              aliases: {
                type: 'array',
                description: describeTool('create_character.parameters.properties.aliases'),
                items: {
                  type: 'object',
                  properties: {
                    name: stringToolParameter(
                      'create_character.parameters.properties.aliases.items.properties.name',
                    ),
                    translation: stringToolParameter(
                      'create_character.parameters.properties.aliases.items.properties.translation',
                    ),
                  },
                  required: ['name', 'translation'],
                },
              },
              append_aliases: {
                type: 'array',
                description:
                  'Aliases to add while keeping the existing ones; an alias whose name already exists gets the new translation. Use this instead of aliases to add a nickname or form of address found during review.',
                items: {
                  type: 'object',
                  properties: {
                    name: { type: 'string', description: 'Alias as written in the source text.' },
                    translation: { type: 'string', description: 'Translation of the alias.' },
                  },
                  required: ['name', 'translation'],
                },
              },
            },
          },
        },
      },
      required: ['characters'],
    },
    execute: (args, ctx) => executeUpsertBatch(args, ctx, 'characters', 'character'),
  },
  {
    name: 'search_memories',
    description: withBuiltinGuidance(
      'search_memories',
      'Search book memories using Tsukuyomi hybrid semantic + keyword retrieval, ranked by relevance with a score per result (or list recent memories when query is omitted). Returns every memory with some match, best first; judge relevance from the score and content.',
    ),
    category: 'worldbuilding',
    permission: 'read_only',
    readOnlyHint: true,
    requiresBookStore: true,
    inputSchema: {
      type: 'object',
      properties: {
        book_id: { type: 'string', description: 'Target book ID (optional if a book is open).' },
        query: { type: 'string', description: 'Natural language query or keywords.' },
        limit: { type: 'number', description: 'Maximum results to return (default 10, max 30).' },
      },
    },
    execute: async (args, ctx) => {
      const resolved = resolveBookFromArgs(args, ctx);
      if (!resolved.ok) return resolved.error;
      const { book } = resolved;

      // 主动搜索由 Agent 自己判断相关性：按分数排序返回，不套用翻译注入时的严格阈值；
      // 不给查询时列出最近的记忆。检索在基底（agent-base/memories），与站内的同名工具共用
      const result = await searchMemories(book.id, args.query, {
        limit: parseLimit(args.limit, 10, 30),
        language: resolved.targetLanguage,
        ranked: true,
        emptyQuery: 'recent',
      });
      if (!result.ok) return agentMcpError('INVALID_ARGS', 'query must be a non-empty string.');
      return {
        book_id: book.id,
        query: result.query,
        memories: result.hits.map(({ memory, score }) => ({
          id: memory.id,
          summary: memory.summary,
          content: memory.content,
          updated_at: memory.updatedAt ?? memory.lastAccessedAt,
          ...(score !== undefined ? { score: Math.round(score * 1000) / 1000 } : {}),
        })),
      };
    },
  },
  {
    name: 'upsert_memory',
    // 记忆只记可复用的翻译决定、不记剧情等要求，取自站内的记忆管理规则
    description: `Create a new book memory or update an existing memory by memory_id. ${getMemoryWorkflowRules('external')}`,
    category: 'worldbuilding',
    permission: 'translate_and_edit',
    readOnlyHint: false,
    requiresBookStore: true,
    inputSchema: {
      type: 'object',
      properties: {
        book_id: { type: 'string', description: 'Target book ID (optional if a book is open).' },
        memory_id: {
          type: 'string',
          description: 'Existing memory ID to update (omit to create new).',
        },
        summary: stringToolParameter('create_memory.parameters.properties.summary'),
        content: stringToolParameter('create_memory.parameters.properties.content'),
      },
      required: ['summary', 'content'],
    },
    execute: async (args, ctx) => {
      const resolved = resolveBookFromArgs(args, ctx);
      if (!resolved.ok) return resolved.error;
      const { book } = resolved;

      // 校验与写入在基底（agent-base/memories），与站内的 create_memory / update_memory 共用
      const result = await saveMemory(
        book.id,
        { id: args.memory_id, summary: args.summary, content: args.content },
        { mode: 'upsert' },
      );
      if (!result.ok) {
        return result.reason === 'NOT_FOUND'
          ? agentMcpError(
              'MEMORY_NOT_FOUND',
              `Memory not found: ${readTrimmedString(args.memory_id)}`,
            )
          : agentMcpError('INVALID_ARGS', 'Both summary and content must be non-empty.');
      }
      const { memory, action } = result;
      return { book_id: book.id, id: memory.id, action, summary: memory.summary };
    },
  },
  {
    name: 'list_memories',
    description:
      'List all memories of a book page by page (newest first), with summaries and optionally full content. Use search_memories to find memories about a topic; use this to review or clean up everything.',
    category: 'worldbuilding',
    permission: 'read_only',
    readOnlyHint: true,
    requiresBookStore: true,
    inputSchema: {
      type: 'object',
      properties: {
        book_id: { type: 'string', description: 'Target book ID (optional if a book is open).' },
        limit: { type: 'number', description: 'Maximum memories to return (default 50, max 200).' },
        offset: {
          type: 'number',
          description: 'Number of memories to skip; pass next_offset from the previous call.',
        },
        include_content: {
          type: 'boolean',
          description: 'Include the full content of each memory (default false: summaries only).',
        },
      },
    },
    execute: async (args, ctx) => {
      const resolved = resolveBookFromArgs(args, ctx);
      if (!resolved.ok) return resolved.error;
      const { book } = resolved;

      const includeContent = args.include_content === true;
      // 排序与分页在基底（agent-base/memories）：按创建时间从新到旧
      const page = await listMemories(book.id, {
        sortBy: 'createdAt',
        offset: parseNonNegativeInt(args.offset, 0),
        limit: parseLimit(args.limit, 50, 200),
      });
      return {
        book_id: book.id,
        total: page.total,
        has_more: page.hasMore,
        next_offset: page.nextOffset,
        memories: page.memories.map((m) => ({
          id: m.id,
          summary: m.summary,
          ...(includeContent ? { content: m.content } : {}),
          created_at: m.createdAt,
          updated_at: m.updatedAt ?? m.lastAccessedAt,
        })),
      };
    },
  },
  {
    name: 'delete_terms',
    description: withBuiltinGuidance(
      'delete_terms',
      'Delete terminology entries by ID (get IDs from list_terms). Existing translations are not changed. Confirm with the user before deleting.',
    ),
    category: 'worldbuilding',
    permission: 'translate_and_edit',
    readOnlyHint: false,
    requiresBookStore: true,
    serializeWritesPerBook: true,
    inputSchema: deleteIdsSchema('term_ids', 'terms'),
    execute: (args, ctx) =>
      executeDeleteBatch(args, ctx, 'term_ids', (bookId, id) => removeEntity('term', bookId, id)),
  },
  {
    name: 'delete_characters',
    description:
      'Delete character settings by ID (get IDs from list_characters). Existing translations are not changed. Confirm with the user before deleting.',
    category: 'worldbuilding',
    permission: 'translate_and_edit',
    readOnlyHint: false,
    requiresBookStore: true,
    serializeWritesPerBook: true,
    inputSchema: deleteIdsSchema('character_ids', 'characters'),
    execute: (args, ctx) =>
      executeDeleteBatch(args, ctx, 'character_ids', (bookId, id) =>
        removeEntity('character', bookId, id),
      ),
  },
  {
    name: 'delete_memories',
    description: withBuiltinGuidance(
      'delete_memories',
      'Delete book memories by ID (get IDs from list_memories or search_memories). Confirm with the user before deleting.',
    ),
    category: 'worldbuilding',
    permission: 'translate_and_edit',
    readOnlyHint: false,
    requiresBookStore: true,
    inputSchema: deleteIdsSchema('memory_ids', 'memories'),
    execute: (args, ctx) =>
      executeDeleteBatch(args, ctx, 'memory_ids', async (bookId, id) => {
        const result = await deleteMemory(bookId, id);
        return result.ok ? result.previous.summary : null;
      }),
  },
  {
    name: 'get_special_instructions',
    description: withBuiltinGuidance(
      'get_special_instructions',
      'Read book-level and optional chapter-level translation, polish, and proofreading special instructions.',
    ),
    category: 'worldbuilding',
    permission: 'read_only',
    readOnlyHint: true,
    requiresBookStore: true,
    inputSchema: {
      type: 'object',
      properties: {
        book_id: { type: 'string', description: 'Target book ID (optional if a book is open).' },
        chapter_id: {
          type: 'string',
          description: 'Optional chapter ID to include chapter-level instructions.',
        },
      },
    },
    execute: (args, ctx) => {
      const resolved = resolveBookFromArgs(args, ctx);
      if (!resolved.ok) return resolved.error;
      const { book } = resolved;

      const chapterId = readTrimmedString(args.chapter_id);
      let chapterSection: Record<string, string> | undefined;
      if (chapterId) {
        const chapter = findChapterInBook(book, chapterId);
        if (!chapter) {
          return agentMcpError('CHAPTER_NOT_FOUND', `Chapter not found: ${chapterId}`);
        }
        chapterSection = {
          chapter_id: chapter.id,
          ...formatInstructions(readInstructions(chapter)),
        };
      }

      return {
        book_id: book.id,
        book: formatInstructions(readInstructions(book)),
        ...(chapterSection ? { chapter: chapterSection } : {}),
      };
    },
  },
  {
    name: 'update_special_instructions',
    description: withBuiltinGuidance(
      'update_special_instructions',
      'Update book-level (or chapter-level when chapter_id is provided) translation, polish, or proofreading special instructions. Each given field is replaced by default; pass mode "append" to add a rule after the existing ones. The response returns the full text now stored for each field written.',
    ),
    category: 'worldbuilding',
    permission: 'translate_and_edit',
    readOnlyHint: false,
    requiresBookStore: true,
    serializeWritesPerBook: true,
    inputSchema: {
      type: 'object',
      properties: {
        book_id: { type: 'string', description: 'Target book ID (optional if a book is open).' },
        chapter_id: {
          type: 'string',
          description:
            'Optional chapter ID; if provided, updates chapter-level instructions instead of book-level.',
        },
        translation_instructions: { type: 'string' },
        polish_instructions: { type: 'string' },
        proofreading_instructions: { type: 'string' },
        mode: {
          type: 'string',
          enum: ['append', 'replace'],
          description:
            "replace (default) overwrites each given field with the new text (an empty string clears it); append adds the new text as a new line after that field's existing instructions, keeping them.",
        },
      },
    },
    execute: async (args, ctx) => {
      const resolved = resolveBookFromArgs(args, ctx);
      if (!resolved.ok) return resolved.error;
      const { book, targetLanguage } = resolved;

      const mode = parseInstructionMode(args.mode);
      if (!mode) {
        return agentMcpError('INVALID_ARGS', 'mode must be "append" or "replace".');
      }
      const chapterId = readTrimmedString(args.chapter_id);
      const chapter = chapterId ? findChapterInBook(book, chapterId) : null;
      if (chapterId && !chapter) {
        return agentMcpError('CHAPTER_NOT_FOUND', `Chapter not found: ${chapterId}`);
      }

      // 合并与写入都在基底（agent-base/special-instructions），与站内的同名工具共用
      const plan = planInstructionsUpdate(chapter ?? book, readInstructionArgs(args), mode);
      if (!plan.ok) {
        return agentMcpError(
          'INVALID_ARGS',
          plan.reason === 'EMPTY_APPEND'
            ? 'mode "append" needs non-empty instructions.'
            : 'Provide at least one of translation_instructions, polish_instructions, or proofreading_instructions.',
        );
      }
      await saveInstructions(book, chapter ?? undefined, plan.next, targetLanguage);
      const written = formatInstructions(plan.next);
      if (chapter) {
        return {
          book_id: book.id,
          scope: 'chapter',
          chapter_id: chapter.id,
          mode,
          instructions: written,
          updated: true,
        };
      }
      return { book_id: book.id, scope: 'book', mode, instructions: written, updated: true };
    },
  },
];
