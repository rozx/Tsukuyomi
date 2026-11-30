/**
 * 记忆召回评测：用真实嵌入模型跑应用里的打分与筛选，报告每个翻译块带出的记忆，
 * 以及 search_memories 的查询结果。改动 memory-scoring / memory-evidence 的常数或
 * 更换嵌入模型之前先跑一遍留底，改完再对比。
 *
 *   bun run eval:memory              # 语义 + 降级两种模式
 *   bun run eval:memory --verbose    # 逐块列出带出、漏掉与多带的记忆
 *   bun run scripts/embedding-eval/compare-models.ts   # 只比较候选模型本身的检索质量
 *
 * 首次运行会从 Hugging Face 下载模型（约 190 MiB），向量缓存在系统临时目录
 * （EMBEDDING_EVAL_CACHE 可改）。
 */
import type { Memory } from 'src/models/memory';
import type { RecallEntity } from 'src/services/memory-evidence';
import {
  DEFAULT_CHAR_BUDGET,
  DEFAULT_MIN_SCORE,
  HARD_ITEM_CAP,
  scoreMemoriesBatch,
  selectByBudget,
  selectTopRelevant,
} from 'src/services/memory-scoring';
import { splitTextForEmbedding, splitTextForRecallQuery } from 'src/utils/embedding-text-segments';
import {
  EVAL_CHARACTERS,
  EVAL_CHUNKS,
  EVAL_MEMORIES,
  EVAL_SEARCH_QUERIES,
  EVAL_TERMS,
  type EvalChunk,
} from './dataset';
import { CURRENT_MODEL, EvalEmbedder, type EvalModel } from './embedder';

const MODEL_VERSION = 'eval';
const CHAPTER_TITLE = '第41話　旅の途中';
const DAY = 24 * 60 * 60 * 1000;

interface ChunkResult {
  chunk: EvalChunk;
  selected: string[];
  hit: string[];
  missed: string[];
  noise: string[];
}

interface EvalSummary {
  label: string;
  /** gold 记忆被带出的比例（按块平均） */
  recall: number;
  conventionRecall: number;
  plotRecall: number;
  /** 平均每块多带的无关记忆条数 */
  noisePerChunk: number;
  /** 不需要任何记忆的块里带出的条数 */
  noiseOnEmptyChunks: number;
  results: ChunkResult[];
}

async function buildMemories(embedder: EvalEmbedder | null, now: number): Promise<Memory[]> {
  const memories: Memory[] = [];
  for (const item of EVAL_MEMORIES) {
    const memory: Memory = {
      id: item.id,
      bookId: 'eval',
      content: item.content,
      summary: item.summary,
      createdAt: now - 10 * DAY,
      lastAccessedAt: now - 10 * DAY,
    };
    if (embedder) {
      // 与 embedding-queue 相同：摘要单独一段，正文按段落切分
      const segments = [item.summary, ...splitTextForEmbedding(item.content)];
      const vectors = await embedder.embed(segments, 'document');
      memory.embeddings = vectors.map((vector) => Array.from(vector));
      memory.embeddingModel = MODEL_VERSION;
    }
    memories.push(memory);
  }
  return memories;
}

function chunkEntities(text: string): RecallEntity[] {
  // 与 context-builder 的 buildChunkEntities 相同：命中条目的原名，译名作为另一种写法
  return [...EVAL_CHARACTERS, ...EVAL_TERMS]
    .filter((entity) => text.includes(entity.name))
    .map((entity) => ({ name: entity.name, alternates: [entity.translation] }));
}

const mean = (values: number[]) =>
  values.length === 0 ? 0 : values.reduce((sum, value) => sum + value, 0) / values.length;

async function evaluate(
  label: string,
  model: EvalModel | null,
  verbose = false,
): Promise<EvalSummary> {
  const now = Date.now();
  const embedder = model ? new EvalEmbedder(model) : null;
  const memories = await buildMemories(embedder, now);
  const results: ChunkResult[] = [];

  for (const chunk of EVAL_CHUNKS) {
    const chunkEmbeddings = embedder
      ? [
          ...(await embedder.embed(splitTextForRecallQuery(CHAPTER_TITLE), 'query')),
          ...(await embedder.embed(splitTextForRecallQuery(chunk.text), 'query')),
        ]
      : undefined;
    const scored = scoreMemoriesBatch(memories, {
      chunkEntities: chunkEntities(chunk.text),
      rawQuery: CHAPTER_TITLE,
      chunkText: chunk.text,
      chunkEmbeddings,
      now,
      expectedModelVersion: chunkEmbeddings ? MODEL_VERSION : undefined,
    });
    const selected = selectByBudget(
      scored,
      DEFAULT_CHAR_BUDGET,
      HARD_ITEM_CAP,
      DEFAULT_MIN_SCORE,
      undefined,
      (memory) => `  - [${memory.id}] ${memory.summary}`.length + 1,
    ).map((memory) => memory.id);
    results.push({
      chunk,
      selected,
      hit: chunk.gold.filter((id) => selected.includes(id)),
      missed: chunk.gold.filter((id) => !selected.includes(id)),
      noise: selected.filter((id) => !chunk.gold.includes(id) && !chunk.optional.includes(id)),
    });
  }
  embedder?.save();

  const withGold = results.filter((result) => result.chunk.gold.length > 0);
  const recallOf = (prefix: string) =>
    mean(
      withGold
        .map((result) => {
          const gold = result.chunk.gold.filter((id) => id.startsWith(prefix));
          return gold.length === 0
            ? null
            : result.hit.filter((id) => id.startsWith(prefix)).length / gold.length;
        })
        .filter((value): value is number => value !== null),
    );
  const summary: EvalSummary = {
    label,
    recall: mean(withGold.map((result) => result.hit.length / result.chunk.gold.length)),
    conventionRecall: recallOf('m-'),
    plotRecall: recallOf('p-'),
    noisePerChunk: mean(results.map((result) => result.noise.length)),
    noiseOnEmptyChunks: results
      .filter((result) => result.chunk.gold.length === 0)
      .reduce((sum, result) => sum + result.selected.length, 0),
    results,
  };

  if (verbose) {
    for (const result of results) {
      console.log(
        `  ${result.chunk.id.padEnd(28)} hit=[${result.hit.join(',')}] missed=[${result.missed.join(',')}] noise=[${result.noise.join(',')}]`,
      );
    }
  }
  return summary;
}

/** search_memories 的默认取舍：查询命中的第一条是否正确、要找的记忆是否都在结果里 */
async function evaluateSearch(label: string, model: EvalModel | null): Promise<void> {
  const now = Date.now();
  const embedder = model ? new EvalEmbedder(model) : null;
  const memories = await buildMemories(embedder, now);
  let top1 = 0;
  let found = 0;
  let returned = 0;
  const misses: string[] = [];
  for (const item of EVAL_SEARCH_QUERIES) {
    const chunkEmbeddings = embedder
      ? await embedder.embed(
          splitTextForEmbedding(item.query, { targetChars: 800, maxSegments: 4 }),
          'query',
        )
      : undefined;
    const results = selectTopRelevant(
      scoreMemoriesBatch(memories, {
        chunkEntities: [],
        rawQuery: item.query,
        chunkEmbeddings,
        now,
        expectedModelVersion: chunkEmbeddings ? MODEL_VERSION : undefined,
      }),
    ).map((entry) => entry.memory.id);
    returned += results.length;
    if (results[0] !== undefined && item.gold.includes(results[0])) top1 += 1;
    if (item.gold.every((id) => results.includes(id))) found += 1;
    else misses.push(`${item.query} → [${results.join(',')}]`);
  }
  embedder?.save();
  const total = EVAL_SEARCH_QUERIES.length;
  console.log(
    `${label.padEnd(34)} 搜索 第一条正确 ${top1}/${total}  找到 ${found}/${total}  平均返回 ${(returned / total).toFixed(1)} 条`,
  );
  for (const miss of misses) console.log(`    未找到: ${miss}`);
}

function printSummary(summary: EvalSummary): void {
  const percent = (value: number) => `${(value * 100).toFixed(0)}%`.padStart(4);
  console.log(
    `${summary.label.padEnd(34)} recall ${percent(summary.recall)}  约定 ${percent(summary.conventionRecall)}  剧情 ${percent(summary.plotRecall)}  多带 ${summary.noisePerChunk.toFixed(2)}/块  空块误带 ${summary.noiseOnEmptyChunks}`,
  );
}

if (import.meta.main) {
  const verbose = process.argv.includes('--verbose');
  const semantic = await evaluate(`语义模式 (${CURRENT_MODEL.key})`, CURRENT_MODEL, verbose);
  const fallback = await evaluate('降级模式（无嵌入）', null, verbose);
  printSummary(semantic);
  printSummary(fallback);
  await evaluateSearch(`语义模式 (${CURRENT_MODEL.key})`, CURRENT_MODEL);
  await evaluateSearch('降级模式（无嵌入）', null);
}
