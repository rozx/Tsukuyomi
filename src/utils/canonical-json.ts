/**
 * 将任意值转换为「规范形式」，一遍遍历完成：
 * - Date → ISO 8601 字符串（与 `serializeDates` 相同）
 * - 对象键按字典序排序（保证 JSON.stringify 输出字节稳定）
 * - 丢弃 undefined 值（JSON.stringify 默认就会丢弃，这里显式跳过以避免空位）
 * - 数组顺序保留（调用方负责在数组语义允许时主动排序，例如按 id）
 *
 * 结果是与输入完全脱钩的普通数据，保证同步路径的哈希输入与上传字节在所有设备上完全一致。
 * 同步时整个书库都要过这一步，所以不拆成「先转日期、再排序」两遍。
 */
function toCanonicalForm(value: unknown): unknown {
  if (value === null || value === undefined) return value;
  if (typeof value !== 'object') return value;
  if (value instanceof Date) return value.toISOString();
  if (Array.isArray(value)) return value.map(toCanonicalForm);
  const entries = Object.entries(value as Record<string, unknown>);
  entries.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  // fromEntries 定义自有属性：`__proto__` 等键（例如译文版本 ID）不会被原型 setter 吞掉
  const canonical: Array<[string, unknown]> = [];
  for (const [key, item] of entries) {
    if (item !== undefined) canonical.push([key, toCanonicalForm(item)]);
  }
  return Object.fromEntries(canonical);
}

/**
 * 把传入值序列化为「规范 JSON」字符串：
 * Date → ISO，所有对象键按字典序排序后 JSON.stringify。
 *
 * 调用场景：
 * 1. 计算 manifest entry 的 SHA-256 哈希输入
 * 2. 上传到 Gist 的文件内容（压缩前的原始 JSON）
 *
 * 这两处都必须产出相同字节序列，才能保证任意设备读回后计算出的哈希与
 * manifest.json 记录的哈希一致——否则会触发空转上传。
 */
export function canonicalStringify(value: unknown): string {
  return JSON.stringify(toCanonicalForm(value));
}
