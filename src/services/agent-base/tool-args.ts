/**
 * 基底 · 读取工具参数里的文字、数字与分页。站内工具与外部 Agent（MCP）的工具
 * 对同一种参数用同一种读法：缺省或非法时用默认值，条数限制在 1..max 之间。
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
