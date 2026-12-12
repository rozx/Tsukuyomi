/** Agent 用书籍语言提供一次事件改写或两个独立主题。检索层不按语言解析原题。 */
export function chapterSubqueries(query: string, input: unknown): string[] {
  if (!Array.isArray(input)) return [];
  const parts = new Set<string>();
  for (const entry of input) {
    if (typeof entry !== 'string') continue;
    const part = entry.trim();
    if (!part || part.length > 256 || part === query.trim()) continue;
    parts.add(part);
    if (parts.size === 2) break;
  }
  return [...parts];
}
