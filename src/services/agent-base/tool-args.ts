/**
 * 基底 · 工具参数：读取参数里的文字、数字与分页，以及按工具的参数定义校验参数。站内工具与
 * 外部 Agent（MCP）的工具对同一种参数用同一种读法：缺省或非法时用默认值，条数限制在
 * 1..max 之间；导入 Agent 在执行前按参数定义把关，不合规的参数整次拒绝。
 */

/** 文字参数：不是字符串时为空字符串，去掉首尾空白 */
export function readTrimmedString(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

/** 非负整数参数：缺省、不是数字或小于 0 时用默认值；小数截去小数部分 */
export function parseNonNegativeInt(value: unknown, fallback: number): number {
  if (value === undefined || value === null) return fallback;
  const num = Number(value);
  if (!Number.isFinite(num) || num < 0) return fallback;
  return Math.trunc(num);
}

/** 条数上限：缺省或非法时用默认值，并限制在 1..max 之间 */
export function parseLimit(value: unknown, fallback: number, max: number): number {
  return Math.min(max, Math.max(1, parseNonNegativeInt(value, fallback)));
}

export interface Page<T> {
  page: T[];
  /** 分页前的总数 */
  total: number;
  has_more: boolean;
  /** 下一页的起点；没有更多时为 null */
  next_offset: number | null;
}

/**
 * 按 limit / offset 参数分页。
 * @param options.defaultLimit 不传 limit 时的条数；null 表示不传 limit 时返回全部
 */
export function paginate<T>(
  items: readonly T[],
  args: { limit?: unknown; offset?: unknown },
  options: { defaultLimit: number | null; maxLimit: number },
): Page<T> {
  const offset = parseNonNegativeInt(args.offset, 0);
  const limit =
    args.limit === undefined && options.defaultLimit === null
      ? items.length
      : parseLimit(args.limit, options.defaultLimit ?? options.maxLimit, options.maxLimit);
  const page = items.slice(offset, offset + limit);
  const hasMore = offset + page.length < items.length;
  return {
    page,
    total: items.length,
    has_more: hasMore,
    next_offset: hasMore ? offset + page.length : null,
  };
}

/** 参数定义（JSON Schema）里校验用到的关键字 */
interface ArgumentSchema {
  type?: string | string[];
  enum?: unknown[];
  properties?: Record<string, ArgumentSchema>;
  required?: string[];
  items?: ArgumentSchema;
  minimum?: number;
  maximum?: number;
  minItems?: number;
  maxItems?: number;
}

/**
 * 参数不符合参数定义的一处。path 是字段的位置：嵌套字段用点号，数组元素用下标，
 * 接在校验时给出的起始位置后面。
 */
export type ToolArgumentIssue =
  | { reason: 'TYPE'; path: string; types: string[] }
  | { reason: 'ENUM' | 'UNKNOWN' | 'MISSING'; path: string }
  | { reason: 'MINIMUM' | 'MAXIMUM' | 'MIN_ITEMS' | 'MAX_ITEMS'; path: string; limit: number };

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function matchesType(type: string, value: unknown): boolean {
  switch (type) {
    case 'string':
      return typeof value === 'string';
    case 'boolean':
      return typeof value === 'boolean';
    case 'integer':
      return Number.isSafeInteger(value);
    case 'number':
      return typeof value === 'number' && Number.isFinite(value);
    case 'array':
      return Array.isArray(value);
    case 'object':
      return isPlainObject(value);
    case 'null':
      return value === null;
    default:
      return true;
  }
}

function findObjectIssue(
  schema: ArgumentSchema,
  value: Record<string, unknown>,
  path: string,
): ToolArgumentIssue | null {
  const properties = schema.properties ?? {};
  const childPath = (key: string) => (path ? `${path}.${key}` : key);
  for (const key of Object.keys(value)) {
    if (!Object.hasOwn(properties, key)) return { reason: 'UNKNOWN', path: childPath(key) };
    const issue = findIssue(properties[key]!, value[key], childPath(key));
    if (issue) return issue;
  }
  const missing = (schema.required ?? []).find((key) => !Object.hasOwn(value, key));
  return missing === undefined ? null : { reason: 'MISSING', path: childPath(missing) };
}

function findArrayIssue(
  schema: ArgumentSchema,
  value: unknown[],
  path: string,
): ToolArgumentIssue | null {
  if (schema.minItems !== undefined && value.length < schema.minItems)
    return { reason: 'MIN_ITEMS', path, limit: schema.minItems };
  if (schema.maxItems !== undefined && value.length > schema.maxItems)
    return { reason: 'MAX_ITEMS', path, limit: schema.maxItems };
  const { items } = schema;
  if (!items) return null;
  for (const [index, item] of value.entries()) {
    const issue = findIssue(items, item, `${path}[${index}]`);
    if (issue) return issue;
  }
  return null;
}

function findRangeIssue(
  schema: ArgumentSchema,
  value: number,
  path: string,
): ToolArgumentIssue | null {
  if (schema.minimum !== undefined && value < schema.minimum)
    return { reason: 'MINIMUM', path, limit: schema.minimum };
  if (schema.maximum !== undefined && value > schema.maximum)
    return { reason: 'MAXIMUM', path, limit: schema.maximum };
  return null;
}

function findIssue(schema: ArgumentSchema, value: unknown, path: string): ToolArgumentIssue | null {
  const types = schema.type === undefined ? [] : [schema.type].flat();
  if (types.length && !types.some((type) => matchesType(type, value)))
    return { reason: 'TYPE', path, types };
  if (schema.enum && !schema.enum.includes(value)) return { reason: 'ENUM', path };
  if (typeof value === 'number') return findRangeIssue(schema, value, path);
  if (Array.isArray(value)) return findArrayIssue(schema, value, path);
  if (isPlainObject(value) && (schema.properties || schema.required))
    return findObjectIssue(schema, value, path);
  return null;
}

/**
 * 按工具的参数定义校验参数，返回第一处不合规的地方；合规时为 null。
 *
 * 只覆盖工具定义实际使用的 JSON Schema 关键字（type / enum / properties / required / items /
 * minimum / maximum / minItems / maxItems）；声明了 properties 的对象拒绝未知字段，防止模型
 * 借额外字段伪造确认、任务身份等宿主信息。先查已有字段（按参数里的先后），再查缺失的必填字段。
 * @param path 参数本身的位置（起始位置）；缺省为空
 */
export function findToolArgumentIssue(
  schema: object,
  value: unknown,
  path = '',
): ToolArgumentIssue | null {
  return findIssue(schema, value, path);
}
