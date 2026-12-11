import type { Memory } from 'src/models/memory';
import { MEMORY_EMBEDDING_VERSION } from 'src/utils/memory-embedding-lookup';

/** 取首、中、尾各一段，每段优先保留章内多处出现的字词，避免仅索引开头的寒暄。 */
export function extractOverview(texts: string[]): string {
  const passages = [
    ...new Set(
      texts
        .flatMap((text) => text.split(/\n+/u))
        .map((t) => t.trim())
        .filter(Boolean),
    ),
  ];
  if (passages.length <= 3) return passages.map((t) => t.slice(0, 96)).join('\n');
  const counts = new Map<string, number>();
  const terms = passages.map((text) => {
    const pairs = new Set<string>();
    for (const match of text.slice(0, 160).matchAll(/(?=([\p{L}\p{N}]{2}))/gu))
      pairs.add(match[1]!);
    for (const pair of pairs) counts.set(pair, (counts.get(pair) ?? 0) + 1);
    return pairs;
  });
  const scores = terms.map((pairs) => {
    let weight = 0;
    for (const term of pairs) weight += Math.log(counts.get(term)!);
    return weight / Math.sqrt(Math.max(1, pairs.size));
  });
  return [0, 1, 2]
    .map((group) => {
      let best = Math.floor((group * passages.length) / 3);
      const end = Math.floor(((group + 1) * passages.length) / 3);
      for (let i = best + 1; i < end; i++) if (scores[i]! > scores[best]!) best = i;
      return passages[best]!.slice(0, 96);
    })
    .join('\n');
}

export interface LinkedSummary {
  summary: string;
  vector?: number[] | undefined;
  modified: number;
}

/** @chapter <章节 ID> 将同一本书的记忆摘要用于章节搜索。摘要是记忆向量的首段。 */
export function linkedSummaries(memories: Memory[]): Map<string, LinkedSummary> {
  const linked = new Map<string, LinkedSummary>();
  for (const memory of memories) {
    const id = /^@chapter[ \t]+(\S+)[ \t]*$/mu.exec(memory.content)?.[1];
    const summary = memory.summary?.trim();
    if (!id || !summary) continue;
    const modified = memory.updatedAt ?? memory.createdAt;
    if ((linked.get(id)?.modified ?? -Infinity) >= modified) continue;
    const vector =
      memory.embeddingModel === MEMORY_EMBEDDING_VERSION ? memory.embeddings?.[0] : undefined;
    linked.set(id, { summary, modified, vector });
  }
  return linked;
}

export function matchesChapterTitle(title: string, query: string): boolean {
  const normalize = (value: string) => value.normalize('NFKC').toLowerCase().replace(/\s+/gu, '');
  const needle = normalize(query);
  if (!needle) return false;
  const full = normalize(title);
  return (
    full === needle ||
    full.replace(/^第?[0-9一二三四五六七八九十百千万零〇]+[話话章回節节][.、:：-]*/u, '') === needle
  );
}
