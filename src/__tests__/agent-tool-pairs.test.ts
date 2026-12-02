import { describe, expect, it } from 'vitest';
import './setup';
import { ALL_AGENT_MCP_TOOLS } from 'src/services/agent-mcp';
import { SHARED_TOOL_GUIDANCE } from 'src/services/agent-mcp/tools/shared-descriptions';
import { ToolRegistry } from 'src/services/ai/tools/tool-registry';
import type { ToolDefinition } from 'src/services/ai/tools/types';
import {
  catalogParameter,
  parameterSource,
  TOOL_CATALOG,
} from 'src/services/agent-base/tooling/tool-catalog';
import type { ToolParameterRef } from 'src/services/agent-base/tooling/tool-catalog';
import messages from 'src/i18n';

/**
 * 站内工具与外部 Agent（MCP）工具成对的清单，以及各自声明过的差异。
 *
 * 成对的工具，参数必须取自工具目录（agent-base/tooling/tool-catalog）；确实只有一边才有的参数列在
 * CHANNEL_ONLY 里。有人在某一边直接写了一个参数、或绕开目录改了类型与说明，这里就会失败：
 * 要么改成从目录取，要么在这里写明它是这一通道独有的。
 */

interface Schema {
  type?: string;
  description?: string;
  items?: Schema;
  properties?: Record<string, Schema>;
}

interface Property {
  path: string;
  schema: Schema;
}

/** 列出一个参数声明里的全部参数（含数组元素与对象里的字段） */
function listProperties(schema: Schema, prefix = ''): Property[] {
  return Object.entries(schema.properties ?? {}).flatMap(([name, property]) => {
    const path = prefix + name;
    const nested = property.items
      ? [
          // 元素本身取自目录时（一组 ID），元素也算一个参数
          ...(parameterSource(property.items)
            ? [{ path: `${path}[]`, schema: property.items }]
            : []),
          ...listProperties(property.items, `${path}[].`),
        ]
      : listProperties(property, `${path}.`);
    return [{ path, schema: property }, ...nested];
  });
}

const builtinTools = new Map(
  (ToolRegistry as unknown as { getAllToolDefinitions(): ToolDefinition[] })
    .getAllToolDefinitions()
    .map(({ definition }) => [
      definition.function.name,
      listProperties(definition.function.parameters as Schema),
    ]),
);
const externalTools = new Map(
  ALL_AGENT_MCP_TOOLS.map((tool) => [tool.name, listProperties(tool.inputSchema as Schema)]),
);

const operationOf = (property: Property) => parameterSource(property.schema)?.ref.split('.')[0];

/** 外部工具 → 它取用了哪些工序（工序名就是站内工具名）；shared 是多个工具共用的参数，不算成对 */
function pairedOperations(name: string): string[] {
  const fromParameters = externalTools
    .get(name)!
    .map(operationOf)
    .filter((operation): operation is string => !!operation && operation !== 'shared');
  const guidance = (SHARED_TOOL_GUIDANCE as Record<string, string>)[name];
  return [...new Set([...fromParameters, ...(guidance ? [guidance] : [])])].sort();
}

/** 成对清单：外部工具 → 站内对应的工具 */
const PAIRS: Record<string, string[]> = {
  // 参数相同（外部多一个 book_id）
  move_chapters: ['move_chapters'],
  update_book: ['update_book_info'],
  search_chapters: ['query_chapter'],
  get_special_instructions: ['get_special_instructions'],
  get_help_doc: ['get_help_doc'],
  search_help_docs: ['search_help_docs'],
  // 参数相同但名字或多少不同
  count_occurrences: ['get_occurrences_by_keywords'],
  search_memories: ['search_memories'],
  list_memories: ['list_memories'],
  get_chapter_paragraphs: ['get_chapter_info'],
  update_chapter_title: ['update_chapter_title'],
  // 形状不同：外部把几个站内工具合成一个，或一次处理一批
  navigate_to: ['navigate_to_chapter', 'navigate_to_paragraph'],
  list_terms: ['list_terms', 'search_terms_by_keywords'],
  list_characters: ['list_characters', 'search_characters_by_keywords'],
  upsert_terms: ['create_term', 'update_term'],
  upsert_characters: ['create_character', 'update_character'],
  upsert_memory: ['create_memory', 'update_memory'],
  delete_terms: ['delete_term'],
  delete_characters: ['delete_character'],
  delete_memories: ['delete_memory'],
  update_special_instructions: ['update_special_instructions'],
  search_paragraphs: ['find_paragraph_by_keywords'],
  replace_in_translations: ['batch_replace_translations'],
  submit_translations: ['add_translation_batch'],
};

/** 成对的外部工具里，只有外部才有的参数（不取自目录） */
const CHANNEL_ONLY: Record<string, string[]> = {
  navigate_to: ['target'],
  list_terms: ['keyword', 'compact'],
  list_characters: ['keyword', 'compact'],
  upsert_terms: ['terms'],
  upsert_characters: ['characters', 'characters[].append_aliases'],
  search_memories: ['limit'],
  delete_terms: ['term_ids'],
  delete_characters: ['character_ids'],
  delete_memories: ['memory_ids'],
  update_special_instructions: ['chapter_id'],
  count_occurrences: ['search_in', 'chapter_id'],
  search_paragraphs: [
    'query',
    'regex',
    'case_sensitive',
    'search_in',
    'before_chapter_id',
    'volume_id',
    'order',
  ],
  replace_in_translations: [
    'find',
    'replace_with',
    'original_contains',
    'case_sensitive',
    'dry_run',
    'cursor',
    'write_mode',
    'model_label',
  ],
  get_chapter_paragraphs: ['keyword', 'skip_empty', 'from_end', 'include_history'],
  update_chapter_title: ['title_translation', 'model_label'],
  submit_translations: [
    'paragraphs',
    'write_mode',
    'model_label',
    'chapter_title_translation',
    'return_next_chunk',
    'next_chunk_options',
    'next_chunk_options.mode',
    'next_chunk_options.cursor',
    'next_chunk_options.chunk_size',
    'next_chunk_options.max_paragraphs',
    'next_chunk_options.context_before',
    'next_chunk_options.task_type',
    'next_chunk_options.max_response_bytes',
    'next_chunk_options.include_descriptions',
    'next_chunk_options.compact',
  ],
};

/**
 * 同一个参数在两个通道声明过的差异（改名、默认值与上限、取值范围、补充说明等）。
 * 键是「工具.参数 ← 目录里的参数」，值是取用时给的选项。
 */
const DECLARED_DIFFERENCES: Record<string, unknown> = {
  // —— 站内 ——
  'builtin list_terms.limit ← list_terms.limit': { limits: { default: 'all' } },
  'builtin list_characters.limit ← list_characters.limit': { limits: { default: 'all' } },
  'builtin find_paragraph_by_keywords.max_paragraphs ← find_paragraph_by_keywords.max_paragraphs': {
    limits: { default: 1 },
  },
  'builtin search_paragraphs_by_regex.max_paragraphs ← search_paragraphs_by_regex.max_paragraphs': {
    limits: { default: 1 },
  },
  'builtin batch_replace_translations.max_replacements ← batch_replace_translations.max_replacements':
    { limits: { default: 100 } },
  'builtin query_chapter.limit ← query_chapter.limit': { limits: { default: 5, max: 20 } },
  'builtin get_chapter_info.limit ← get_chapter_info.limit': {
    values: { limitDefault: 30, limitMax: 200 },
  },
  'builtin update_special_instructions.mode ← update_special_instructions.mode': {
    values: { defaultMode: 'append' },
  },
  'builtin list_memories.offset ← list_memories.offset': { range: { minimum: 0 } },
  'builtin list_memories.limit ← list_memories.limit': {
    range: { minimum: 1, maximum: 100 },
    limits: { default: 20, suggested: 50 },
  },
  'builtin add_translation_batch.paragraphs ← add_translation_batch.paragraphs': {
    items: {
      required: ['paragraph_id', 'translated_text'],
      params: { original_text_prefix: { variant: 'disabled' } },
    },
  },
  'builtin add_translation_batch.paragraphs[].original_text_prefix ← add_translation_batch.paragraphs.original_text_prefix':
    { variant: 'disabled' },
  // —— 外部 ——
  'external navigate_to.chapter_id ← navigate_to_chapter.chapter_id': {
    note: 'Required when target is chapter or paragraph.',
  },
  'external navigate_to.paragraph_id ← navigate_to_paragraph.paragraph_id': {
    note: 'Required when target is paragraph.',
  },
  'external search_help_docs.query ← search_help_docs.query': {
    note: 'Case-insensitive. Omit to list all guides.',
  },
  'external search_help_docs.fuzzy ← search_help_docs.fuzzy': {
    note: 'About one differing character per 4 characters of query is tolerated; queries shorter than 4 characters still need an exact match.',
  },
  'external get_help_doc.doc_id ← get_help_doc.doc_id': { note: 'Returned by search_help_docs.' },
  'external update_book.tags ← update_book_info.tags': {
    note: 'Give the full list: it replaces the existing tags (an empty array clears them).',
  },
  'external update_book.alternate_titles ← update_book_info.alternate_titles': {
    note: 'Give the full list: it replaces the existing one (an empty array clears it).',
  },
  'external submit_translations.paragraphs[].original_text_prefix ← add_translation_batch.paragraphs.original_text_prefix':
    {
      variant: 'enabled',
      note: 'Required when book.enableOriginalTextValidation is true; optional otherwise.',
    },
  'external get_chapter_paragraphs.start_index ← get_chapter_info.offset': {
    note: 'Pass next_start_index to continue. Ignored when from_end is true.',
  },
  'external get_chapter_paragraphs.limit ← get_chapter_info.limit': {
    values: { limitDefault: 50, limitMax: 200 },
  },
  'external search_paragraphs.only_translated ← find_paragraph_by_keywords.only_with_translation': {
    note: 'Applied before limit/offset.',
  },
  'external search_paragraphs.limit ← find_paragraph_by_keywords.max_paragraphs': {
    limits: { default: 20, max: 100 },
  },
  'external count_occurrences.keywords ← get_occurrences_by_keywords.keywords': {
    note: 'Case-insensitive, at most 20.',
  },
  'external count_occurrences.fuzzy ← get_occurrences_by_keywords.fuzzy': {
    note: 'Keywords shorter than 4 characters still need an exact match.',
  },
  'external replace_in_translations.max_paragraphs ← batch_replace_translations.max_replacements': {
    limits: { default: 200, max: 1000 },
    note: 'When has_more is true, call again with cursor set to the returned next_cursor.',
  },
  'external search_chapters.limit ← query_chapter.limit': { limits: { default: 5, max: 20 } },
  'external list_terms.limit ← list_terms.limit': { limits: { default: 'all', max: 500 } },
  'external upsert_terms.terms[].id ← update_term.term_id': {
    note: 'Omit to match an existing term by exact name.',
  },
  'external list_characters.limit ← list_characters.limit': {
    limits: { default: 'all', max: 500 },
  },
  'external upsert_characters.characters[].id ← update_character.character_id': {
    note: 'Omit to match an existing character by exact name.',
  },
  'external upsert_characters.characters[].aliases ← create_character.aliases': {
    items: { omit: ['id'] },
  },
  'external search_memories.query ← search_memories.query': {
    note: 'Omit to list recent memories.',
  },
  'external upsert_memory.memory_id ← update_memory.memory_id': {
    note: 'Give it to update that memory; omit to create a new one.',
  },
  'external list_memories.limit ← list_memories.limit': { limits: { default: 50, max: 200 } },
  'external list_memories.offset ← list_memories.offset': {
    note: 'Pass next_offset from the previous call.',
  },
  'external delete_terms.term_ids[] ← delete_term.term_id': {},
  'external delete_characters.character_ids[] ← delete_character.character_id': {},
  'external delete_memories.memory_ids[] ← delete_memory.memory_id': {},
  'external update_special_instructions.translation_instructions ← update_special_instructions.instructions':
    {},
  'external update_special_instructions.polish_instructions ← update_special_instructions.instructions':
    {},
  'external update_special_instructions.proofreading_instructions ← update_special_instructions.instructions':
    {},
  'external update_special_instructions.mode ← update_special_instructions.mode': {
    values: { defaultMode: 'replace' },
    note: 'Applies to every field given in this call.',
  },
};

/** 说明取自基底指南（agent-base/guide/rules）的外部工具 */
const GUIDE_BASED = ['upsert_characters', 'upsert_memory'];

describe('站内工具与外部工具成对的部分取自同一份定义', () => {
  it('成对清单与实际取用的工序一致', () => {
    const actual = Object.fromEntries(
      [...externalTools.keys()]
        .map((name) => [name, pairedOperations(name)] as const)
        .filter(([, operations]) => operations.length > 0),
    );
    const expected = Object.fromEntries(
      Object.entries(PAIRS).map(([name, operations]) => [name, [...operations].sort()]),
    );
    expect(actual).toEqual(expected);
    // 清单里的站内工具都确实存在
    for (const operation of Object.values(PAIRS).flat()) {
      expect(builtinTools.has(operation), operation).toBe(true);
    }
  });

  it('目录里的每道工序都有一个站内工具，它的全部参数取自这道工序', () => {
    for (const operation of Object.keys(TOOL_CATALOG)) {
      if (operation === 'shared') continue;
      const properties = builtinTools.get(operation);
      expect(properties, `${operation} 不是站内工具`).toBeDefined();
      for (const property of properties!) {
        expect(operationOf(property), `${operation}.${property.path} 没有取自目录`).toBe(operation);
      }
    }
  });

  it('成对的外部工具：参数要么取自目录，要么是写明的外部独有参数', () => {
    for (const name of Object.keys(PAIRS)) {
      const inline = externalTools
        .get(name)!
        .filter((property) => !parameterSource(property.schema))
        .map((property) => property.path);
      expect(inline, `${name} 里不取自目录的参数`).toEqual(CHANNEL_ONLY[name] ?? []);
    }
    expect(Object.keys(CHANNEL_ONLY).filter((name) => !(name in PAIRS))).toEqual([]);
  });

  it('取自目录的参数与目录现在给出的声明一致（没有在取用后再改）', () => {
    let checked = 0;
    for (const tools of [builtinTools, externalTools]) {
      for (const [name, properties] of tools) {
        for (const { path, schema } of properties) {
          const source = parameterSource(schema);
          if (!source) continue;
          expect(schema, `${name}.${path}`).toEqual(
            catalogParameter(source.ref as ToolParameterRef, source.options),
          );
          checked++;
        }
      }
    }
    expect(checked).toBeGreaterThan(200);
  });

  it('同一个参数在两个通道的差异都是声明过的选项', () => {
    const lastName = (path: string) => path.replaceAll('[]', '').split('.').at(-1);
    const actual: Record<string, unknown> = {};
    const collect = (channel: string, tools: Map<string, Property[]>) => {
      for (const [name, properties] of tools) {
        for (const { path, schema } of properties) {
          const source = parameterSource(schema);
          if (!source || source.ref.startsWith('shared.')) continue;
          const { audience: _audience, ...options } = source.options;
          // 名字相同、又没给选项的参数与目录完全一致，不算差异
          if (lastName(path) === lastName(source.ref) && Object.keys(options).length === 0)
            continue;
          actual[`${channel} ${name}.${path} ← ${source.ref}`] = options;
        }
      }
    };
    collect('builtin', builtinTools);
    collect('external', externalTools);
    expect(actual).toEqual(DECLARED_DIFFERENCES);
  });

  it('外部工具的说明：取自目录的不少于现有数量，防止退回各写各的', () => {
    let derived = 0;
    let inline = 0;
    for (const tool of ALL_AGENT_MCP_TOOLS) {
      // 工具本身的说明：带上站内说明原文或基底指南的算共用
      if (tool.name in SHARED_TOOL_GUIDANCE || GUIDE_BASED.includes(tool.name)) derived++;
      else inline++;
      for (const { schema } of listProperties(tool.inputSchema as Schema)) {
        if (schema.description === undefined) continue;
        if (parameterSource(schema)) derived++;
        else inline++;
      }
    }
    // 迁移前是 34 / 180（共 214 处）；新增参数应当让 derived 变多，而不是 inline 变多
    expect(derived).toBeGreaterThanOrEqual(116);
    expect(inline).toBeLessThanOrEqual(106);
  });

  it('各通道的片段成对出现：一边有的名字另一边也有', () => {
    const names = (audience: string) =>
      Object.keys(messages['zh-CN'].aiTools)
        .filter((key) => key.startsWith(`audience__${audience}__`))
        .map((key) => key.slice(`audience__${audience}__`.length))
        .sort();
    expect(names('builtin').length).toBeGreaterThan(0);
    expect(names('external')).toEqual(names('builtin'));
  });
});
