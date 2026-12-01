import type { AITool } from 'src/services/ai/types/ai-service';
import type { AgentMessageKey } from 'src/i18n/types';
import messages from 'src/i18n';
import { agentText } from 'src/i18n/translate';
import { TRANSLATION_BATCH_LIMITS } from 'src/services/ai/constants';

/** 工具说明只给模型阅读，保持简中单源；缺失资源时拒绝。 */
type DescriptionCatalog = 'aiTools' | 'aiImportTools';
export function singleIdToolParameters(
  name: string,
  idField: string,
): AITool['function']['parameters'] {
  return {
    type: 'object',
    properties: { [idField]: stringToolParameter(name + '.parameters.properties.' + idField) },
    required: [idField],
  };
}

/**
 * 工具说明的使用方。部分说明由站内工具与外部 Agent（MCP）的工具共用同一份文字，
 * 只有其中提到的工具名与参数写法因使用方而异（见 tools.ts 里的 audience__* 片段）。
 */
export type ToolAudience = 'builtin' | 'external';

/** 说明里要填入的值（默认值、上限等，由各通道自己给出） */
export type ToolDescriptionValues = Record<string, string | number>;

/** 一个通道的全部片段：tools.ts 里 audience__<使用方>__<名称> 的键，各通道必须成对出现 */
const audienceFragmentCache = new Map<ToolAudience, Record<string, string>>();

function audienceFragments(audience: ToolAudience): Record<string, string> {
  const cached = audienceFragmentCache.get(audience);
  if (cached) return cached;
  const prefix = `audience__${audience}__`;
  const fragments = Object.fromEntries(
    Object.keys(messages['zh-CN'].aiTools)
      .filter((key) => key.startsWith(prefix))
      .map((key) => [key.slice(prefix.length), agentText(`aiTools.${key}` as AgentMessageKey)]),
  );
  audienceFragmentCache.set(audience, fragments);
  return fragments;
}

/** 说明原文里的具名占位符（{name}）；转义写法 {'{'} 不算 */
const PLACEHOLDER = /\{(\w+)\}/g;

function toolDescription(
  path: string,
  catalogName: DescriptionCatalog,
  audience: ToolAudience = 'builtin',
  extraValues: ToolDescriptionValues = {},
): string {
  const key = path.replaceAll('.', '__');
  const catalog = messages['zh-CN'][catalogName] as Record<string, string>;
  const source = catalog[key];
  if (typeof source !== 'string') throw new Error('MISSING_TOOL_DESCRIPTION: ' + path);
  const values: ToolDescriptionValues = {
    max: TRANSLATION_BATCH_LIMITS.normal,
    tolerance: TRANSLATION_BATCH_LIMITS.withTolerance,
    doubleMax: TRANSLATION_BATCH_LIMITS.remaining,
    ...(catalogName === 'aiTools' ? audienceFragments(audience) : {}),
    ...extraValues,
  };
  // 占位符没有对应的值时会被渲染成空白：宁可拒绝，也不把缺字的说明交给模型
  for (const [, name] of source.matchAll(PLACEHOLDER)) {
    if (!(name! in values)) {
      throw new Error(`MISSING_TOOL_DESCRIPTION_VALUE: ${path} 需要 ${name}`);
    }
  }
  return agentText((catalogName + '.' + key) as AgentMessageKey, values);
}

export function describeTool(
  path: string,
  audience: ToolAudience = 'builtin',
  values?: ToolDescriptionValues,
): string {
  return toolDescription(path, 'aiTools', audience, values);
}

/** 条数的默认值与上限：数值由各通道给出，写法只有这一份 */
export interface ToolLimits {
  /** 默认条数；'all' 表示默认返回全部 */
  default?: number | 'all';
  /** 上限（超出时截到这个数） */
  max?: number;
  /** 建议不超过（不强制） */
  suggested?: number;
}

/** 把默认值与上限写成说明里的一小段，如「默认 20，最多 100」 */
export function describeLimits(limits: ToolLimits): string {
  const parts: string[] = [];
  if (limits.default === 'all') parts.push(describeTool('limits.defaultAll'));
  else if (limits.default !== undefined) {
    parts.push(describeTool('limits.default', 'builtin', { value: limits.default }));
  }
  if (limits.max !== undefined) {
    parts.push(describeTool('limits.max', 'builtin', { value: limits.max }));
  }
  if (limits.suggested !== undefined) {
    parts.push(describeTool('limits.suggested', 'builtin', { value: limits.suggested }));
  }
  return parts.join('，');
}

/** 普通工具共用的字符串参数声明。 */
export function stringToolParameter(path: string): { type: 'string'; description: string } {
  return { type: 'string', description: describeTool(path) };
}

/** 复用普通工具的元信息与对象参数外壳。 */
export function toolDefinition(name: string, parameters: AITool['function']['parameters']): AITool {
  return {
    type: 'function',
    function: {
      name,
      description: describeTool(name),
      parameters,
    },
  };
}

export function describeImportTool(path: string): string {
  return toolDescription(path, 'aiImportTools');
}

/**
 * 交给模型前的定稿：协议字段原样克隆并递归冻结，避免调用方修改共享定义。
 * 普通工具的说明在声明处已经取好（describeTool 或工具目录，可能带有各通道填入的默认值与上限），
 * 这里原样保留；导入工具按所在路径重新取说明。
 */
export function finalizeToolDefinition(
  tool: AITool,
  catalogName: DescriptionCatalog = 'aiTools',
): AITool {
  const clone = (value: unknown, path: string[]): unknown => {
    if (Array.isArray(value))
      return Object.freeze(value.map((item, index) => clone(item, [...path, String(index)])));
    if (!value || typeof value !== 'object') return value;
    const entries = Object.entries(value).map(([key, item]) => {
      if (key === 'description' && typeof item === 'string') {
        if (catalogName === 'aiTools') {
          if (!item.trim()) throw new Error('MISSING_TOOL_DESCRIPTION: ' + path.join('.'));
          return [key, item];
        }
        return [key, toolDescription(path.join('.'), catalogName)];
      }
      return [key, clone(item, [...path, key])];
    });
    return Object.freeze(Object.fromEntries(entries));
  };
  return Object.freeze({
    type: tool.type,
    function: clone(tool.function, [tool.function.name]),
  }) as AITool;
}
