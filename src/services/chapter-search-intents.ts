/** 只保留当前表述独有的连续写法，共用的人名、术语不提供区分证据。 */
export function distinctPhrases(text: string, other: string): string[] {
  const anchors = new Set<string>();
  for (const [, phrase] of text.matchAll(/(?=([\p{L}\p{N}\p{M}]{4}))/gu)) {
    if (phrase && !other.includes(phrase)) anchors.add(phrase);
  }
  return [...anchors];
}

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
