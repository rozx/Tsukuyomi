import { APP_LOCALES } from 'src/models/locale';
import type { AITool } from 'src/services/ai/types/ai-service';
import { describeLimits, describeTool } from './tool-descriptions';
import type { ToolAudience, ToolDescriptionValues, ToolLimits } from './tool-descriptions';

/**
 * 工具目录：站内工具与外部 Agent（MCP）工具共用的参数定义。
 *
 * 一道「工序」（基底里的一项操作）在这里只定义一次：有哪些参数、各是什么类型、能取哪些值、
 * 哪些必填。说明文字不写在这里，按「工序.parameters.properties.参数」的路径取自
 * i18n 的 aiTools（简中单源；工序名沿用站内工具名，所以键与原来一致）。
 *
 * 两个通道的工具文件都从这里取：站内用 catalogTool 得到整个工具声明；外部工具的形状常常不同
 * （批量、合并成一个工具、多一个 book_id），就用 catalogParameter 逐个取参数来拼。
 * 两边相同的默认条数与上限也写在这里（TOOL_LIMITS），工具实际用的数取自同一处。
 * 两边确实不同的地方（略去、必填、个别默认值、补一句本通道的话）作为选项在取用处声明，
 * 不另写一份定义。agent-tool-pairs.test.ts 校验成对的工具没有绕开这里。
 */

/** 数组元素是对象时，各字段的定义 */
interface CatalogObject {
  readonly type: 'object';
  readonly properties: Readonly<Record<string, CatalogParameter>>;
  readonly required?: readonly string[];
}

/** 目录里一个参数的定义（不含说明文字） */
export interface CatalogParameter {
  readonly type: 'string' | 'number' | 'boolean' | 'array';
  readonly enum?: readonly string[];
  readonly items?: { readonly type: 'string' } | CatalogObject;
  /** 说明有几条可选的写法时（如按开关切换），列出各写法的名字；取用时必须指明 */
  readonly variants?: readonly string[];
  /** 两个通道相同的默认条数与上限；某个通道确实不同的那一项在取用时给出 */
  readonly limits?: ToolLimits;
  /** 两个通道相同的、要填进说明里的值 */
  readonly values?: ToolDescriptionValues;
}

interface CatalogOperation {
  readonly parameters: Readonly<Record<string, CatalogParameter>>;
  /** 必填参数；显式写空数组的工序在声明里也带空的 required */
  readonly required?: readonly string[];
}

const text: CatalogParameter = { type: 'string' };
const flag: CatalogParameter = { type: 'boolean' };
const count: CatalogParameter = { type: 'number' };
const texts: CatalogParameter = { type: 'array', items: { type: 'string' } };
const oneOf = (...values: string[]): CatalogParameter => ({ type: 'string', enum: values });
const limited = (limits: ToolLimits): CatalogParameter => ({ type: 'number', limits });

/**
 * 两个通道共用的默认条数与上限：参数说明里写的数与工具实际用的数都取自这里。
 * 只有段落搜索的默认条数两边不同（站内每条命中还带相关记忆，默认只取 1 条），由各自给出。
 */
export const TOOL_LIMITS = {
  /** 术语、角色列表：默认全部，一次最多这么多 */
  entityList: { default: 'all', max: 500 },
  /** 段落搜索一次最多返回的段落数 */
  paragraphSearch: { max: 100 },
  /** 批量替换一次最多改的段落数 */
  replace: { default: 200, max: 1000 },
  /** 语义搜索章节 */
  chapterSearch: { default: 5, max: 20 },
  /** 分页读章节正文 */
  chapterPage: { default: 50, max: 200 },
  /** 记忆列表 */
  memoryList: { default: 50, max: 200 },
} as const satisfies Record<string, ToolLimits>;

/** 角色别名：id 只有站内使用（改名时保留稳定 ID） */
const aliases: CatalogParameter = {
  type: 'array',
  items: {
    type: 'object',
    properties: { id: text, name: text, translation: text },
    required: ['name', 'translation'],
  },
};
const sex = oneOf('male', 'female', 'other');
const listEntities: CatalogOperation = {
  parameters: {
    chapter_id: text,
    all_chapters: flag,
    limit: limited(TOOL_LIMITS.entityList),
    offset: count,
  },
  required: [],
};
const searchEntities: CatalogOperation = {
  parameters: { keywords: texts, translation_only: flag, include_memory: flag, fuzzy: flag },
  required: ['keywords'],
};

export const TOOL_CATALOG = {
  // 不属于某一道工序、多个工具共用的参数
  shared: {
    parameters: {
      book_id: text,
      chapter_id: text,
      target_language: oneOf(...APP_LOCALES),
      offset: count,
      fuzzy: flag,
    },
  },

  // 术语
  create_term: {
    parameters: { name: text, translation: text, description: text },
    required: ['name', 'translation'],
  },
  update_term: {
    parameters: { term_id: text, translation: text, description: text },
    required: ['term_id'],
  },
  delete_term: { parameters: { term_id: text }, required: ['term_id'] },
  list_terms: listEntities,
  search_terms_by_keywords: searchEntities,
  get_occurrences_by_keywords: {
    parameters: { keywords: texts, fuzzy: flag },
    required: ['keywords'],
  },

  // 角色
  create_character: {
    parameters: {
      name: text,
      translation: text,
      sex,
      description: text,
      speaking_style: text,
      aliases,
    },
    required: ['name', 'translation'],
  },
  update_character: {
    parameters: {
      character_id: text,
      name: text,
      translation: text,
      sex,
      description: text,
      speaking_style: text,
      aliases,
    },
    required: ['character_id'],
  },
  delete_character: { parameters: { character_id: text }, required: ['character_id'] },
  list_characters: listEntities,
  search_characters_by_keywords: searchEntities,

  // 段落搜索与批量替换
  find_paragraph_by_keywords: {
    parameters: {
      keywords: texts,
      translation_keywords: texts,
      chapter_id: text,
      limit: limited(TOOL_LIMITS.paragraphSearch),
      only_translated: flag,
      include_memory: flag,
    },
    required: [],
  },
  search_paragraphs_by_regex: {
    parameters: {
      regex_pattern: text,
      chapter_id: text,
      limit: limited(TOOL_LIMITS.paragraphSearch),
      only_translated: flag,
      search_in_translation: flag,
    },
    required: ['regex_pattern'],
  },
  batch_replace_translations: {
    parameters: {
      keywords: texts,
      original_keywords: texts,
      replacement_text: text,
      chapter_id: text,
      replace_all_translations: flag,
      max_paragraphs: limited(TOOL_LIMITS.replace),
    },
    required: ['replacement_text'],
  },

  // 书籍与章节
  query_chapter: {
    parameters: {
      query: text,
      subqueries: texts,
      contrast: text,
      rerank: flag,
      limit: limited(TOOL_LIMITS.chapterSearch),
    },
    required: ['query'],
  },
  get_chapter_info: {
    parameters: {
      chapter_id: text,
      limit: {
        type: 'number',
        values: {
          limitDefault: TOOL_LIMITS.chapterPage.default,
          limitMax: TOOL_LIMITS.chapterPage.max,
        },
      },
      start_index: count,
      include_memory: flag,
    },
    required: ['chapter_id'],
  },
  update_chapter_title: {
    parameters: { chapter_id: text, title_original: text, title_translation: text },
    required: ['chapter_id'],
  },
  move_chapters: {
    parameters: {
      chapter_ids: texts,
      target_volume_id: text,
      new_volume_title: text,
      before_chapter_id: text,
      after_chapter_id: text,
      position: oneOf('start', 'end'),
    },
    required: ['chapter_ids'],
  },
  update_book_info: {
    parameters: { description: text, tags: texts, author: text, alternate_titles: texts },
    required: [],
  },

  // 特殊指令
  get_special_instructions: { parameters: { chapter_id: text }, required: [] },
  update_special_instructions: {
    parameters: {
      chapter_id: text,
      translation_instructions: text,
      polish_instructions: text,
      proofreading_instructions: text,
      mode: oneOf('append', 'replace'),
    },
    required: [],
  },

  // 记忆
  list_memories: {
    parameters: {
      offset: count,
      limit: limited(TOOL_LIMITS.memoryList),
      sort_by: oneOf('createdAt', 'lastAccessedAt'),
      include_content: flag,
    },
    required: [],
  },
  search_memories: { parameters: { query: text }, required: [] },
  create_memory: { parameters: { content: text, summary: text }, required: ['content', 'summary'] },
  update_memory: {
    parameters: { memory_id: text, content: text, summary: text },
    required: ['memory_id', 'content', 'summary'],
  },
  delete_memory: { parameters: { memory_id: text }, required: ['memory_id'] },

  // 界面跳转
  navigate_to_chapter: { parameters: { chapter_id: text }, required: ['chapter_id'] },
  navigate_to_paragraph: { parameters: { paragraph_id: text }, required: ['paragraph_id'] },

  // 提交译文
  add_translation_batch: {
    parameters: {
      paragraphs: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            paragraph_id: text,
            original_text_prefix: { type: 'string', variants: ['enabled', 'disabled'] },
            translated_text: text,
          },
          required: ['paragraph_id', 'translated_text'],
        },
      },
    },
    required: ['paragraphs'],
  },

  // 帮助文档
  search_help_docs: { parameters: { query: text, fuzzy: flag }, required: [] },
  get_help_doc: { parameters: { doc_id: text }, required: ['doc_id'] },
} as const satisfies Record<string, CatalogOperation>;

export type ToolOperation = keyof typeof TOOL_CATALOG;

/** 「工序.参数」，或数组元素里的字段「工序.参数.字段」 */
export type ToolParameterRef = `${ToolOperation}.${string}`;

/** 一组字段（整套参数，或数组元素里的字段）的通道选项 */
export interface ToolFieldsOptions {
  /** 本通道不提供的参数 */
  omit?: readonly string[];
  /** 本通道的参数名：目录里的名字 → 本通道的名字 */
  rename?: Readonly<Record<string, string>>;
  /** 本通道的必填项（用目录里的名字）；不给时沿用目录 */
  required?: readonly string[];
  /** 各参数自己的选项（用目录里的名字） */
  params?: Readonly<Record<string, ToolParameterOptions>>;
}

/** 取用一个参数时的通道选项 */
export interface ToolParameterOptions {
  /** 说明里的工具名与参数写法按哪个通道（默认站内） */
  audience?: ToolAudience;
  /** 说明里要填的值 */
  values?: ToolDescriptionValues;
  /** 本通道的默认条数与上限，填进说明里的 {limits} */
  limits?: ToolLimits;
  /** 选用说明的哪一种写法（参数在目录里登记了 variants 时必填） */
  variant?: string;
  /** 只对本通道成立的补充，接在说明后面 */
  note?: string;
  /** 数组元素是对象时，元素字段的选项 */
  items?: ToolFieldsOptions;
}

export interface ToolOperationOptions extends ToolFieldsOptions {
  audience?: ToolAudience;
}

/** 由目录得到的参数声明（JSON Schema 片段） */
export interface ToolParameterSchema {
  type: string;
  description?: string;
  enum?: string[];
  items?: {
    type: string;
    properties?: Record<string, ToolParameterSchema>;
    required?: string[];
  };
}

interface ParameterSource {
  ref: string;
  options: ToolParameterOptions;
}

/** 每个由目录得到的参数声明的出处，供测试核对「成对的工具没有绕开目录」 */
const sources = new WeakMap<object, ParameterSource>();

/** 一个参数声明取自目录的哪个参数、用了哪些通道选项；不是由目录得到的返回 undefined */
export function parameterSource(schema: object): ParameterSource | undefined {
  return sources.get(schema);
}

function unknownParameter(ref: string): never {
  throw new Error('UNKNOWN_TOOL_PARAMETER: ' + ref);
}

function describeParameter(
  definition: CatalogParameter,
  descriptionPath: string,
  options: ToolParameterOptions,
): string {
  let path = descriptionPath;
  if (definition.variants) {
    if (!options.variant || !definition.variants.includes(options.variant)) {
      throw new Error(
        `MISSING_TOOL_DESCRIPTION_VALUE: ${descriptionPath} 需要 variant（${definition.variants.join(' / ')}）`,
      );
    }
    path += '.' + options.variant;
  }
  // 默认条数与上限：目录里是两边相同的部分，通道给的选项只补上或改掉它自己不同的那一项
  const limits = { ...definition.limits, ...options.limits };
  const described = describeTool(path, options.audience ?? 'builtin', {
    ...(Object.keys(limits).length ? { limits: describeLimits(limits) } : {}),
    ...definition.values,
    ...options.values,
  });
  if (!options.note) return described;
  // 说明没有以句末标点收尾时补上句号，再接本通道的补充
  const closed = /[。．.！？!?；;]$/.test(described) ? described : `${described}。`;
  return `${closed} ${options.note}`;
}

/** 一组字段：按通道选项略去、改名，并给出本通道的必填项 */
function buildFields(
  ref: string,
  descriptionPath: string,
  fields: Readonly<Record<string, CatalogParameter>>,
  catalogRequired: readonly string[] | undefined,
  options: ToolFieldsOptions,
  audience: ToolAudience | undefined,
): { properties: Record<string, ToolParameterSchema>; required: string[] } {
  const known = (name: string) => (name in fields ? name : unknownParameter(`${ref}.${name}`));
  const omitted = new Set((options.omit ?? []).map(known));
  Object.keys(options.rename ?? {}).forEach(known);
  Object.keys(options.params ?? {}).forEach(known);
  const channelName = (name: string) => options.rename?.[name] ?? name;

  const properties: Record<string, ToolParameterSchema> = {};
  for (const [name, definition] of Object.entries(fields)) {
    if (omitted.has(name)) continue;
    const own = options.params?.[name] ?? {};
    properties[channelName(name)] = buildParameter(
      `${ref}.${name}`,
      `${descriptionPath}.properties.${name}`,
      definition,
      audience && !own.audience ? { audience, ...own } : own,
    );
  }
  const required = (options.required ?? catalogRequired ?? [])
    .map(known)
    .filter((name) => !omitted.has(name))
    .map(channelName);
  return { properties, required };
}

function buildParameter(
  ref: string,
  descriptionPath: string,
  definition: CatalogParameter,
  options: ToolParameterOptions,
): ToolParameterSchema {
  const schema: ToolParameterSchema = { type: definition.type };
  if (definition.enum) schema.enum = [...definition.enum];
  if (definition.items?.type === 'string') schema.items = { type: 'string' };
  else if (definition.items) {
    const { properties, required } = buildFields(
      ref,
      `${descriptionPath}.items`,
      definition.items.properties,
      definition.items.required,
      options.items ?? {},
      options.audience,
    );
    schema.items = { type: 'object', properties, ...(required.length ? { required } : {}) };
  }
  schema.description = describeParameter(definition, descriptionPath, options);
  sources.set(schema, { ref, options });
  return schema;
}

/** 按「工序.参数(.字段)」在目录里找到定义与它的说明路径 */
function locate(ref: string): { definition: CatalogParameter; descriptionPath: string } {
  const [operation, name, field, ...rest] = ref.split('.');
  const catalog: Record<string, CatalogOperation> = TOOL_CATALOG;
  const top = operation && name ? catalog[operation]?.parameters[name] : undefined;
  if (!top || rest.length) return unknownParameter(ref);
  const topPath = `${operation}.parameters.properties.${name}`;
  if (!field) return { definition: top, descriptionPath: topPath };
  const nested = top.items?.type === 'object' ? top.items.properties[field] : undefined;
  if (!nested) return unknownParameter(ref);
  return { definition: nested, descriptionPath: `${topPath}.items.properties.${field}` };
}

/** 取目录里的一个参数，按通道选项得到它的声明 */
export function catalogParameter(
  ref: ToolParameterRef,
  options: ToolParameterOptions = {},
): ToolParameterSchema {
  const { definition, descriptionPath } = locate(ref);
  return buildParameter(ref, descriptionPath, definition, options);
}

/** 取一道工序的整套参数，按通道选项得到 JSON Schema */
export function catalogParameters(
  operation: ToolOperation,
  options: ToolOperationOptions = {},
): { type: 'object'; properties: Record<string, ToolParameterSchema>; required?: string[] } {
  const definition: CatalogOperation = TOOL_CATALOG[operation];
  const { properties, required } = buildFields(
    operation,
    `${operation}.parameters`,
    definition.parameters,
    definition.required,
    options,
    options.audience,
  );
  // 目录里显式写了空的 required、且通道没有改写时，声明里照样带上空数组（与原有协议一致）
  const explicitEmpty = !options.required && definition.required !== undefined;
  return {
    type: 'object',
    properties,
    ...(required.length || explicitEmpty ? { required } : {}),
  };
}

/** 站内工具：工具名就是工序名，整个声明由目录得到 */
export function catalogTool(name: ToolOperation, options: ToolFieldsOptions = {}): AITool {
  return {
    type: 'function',
    function: {
      name,
      description: describeTool(name),
      parameters: catalogParameters(name, options),
    },
  };
}
