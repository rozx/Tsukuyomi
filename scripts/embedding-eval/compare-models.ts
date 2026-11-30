/**
 * 候选嵌入模型对比：只看模型本身的检索质量，不经过应用的打分融合。
 *
 *   bun run scripts/embedding-eval/compare-models.ts <模型 key>...
 *
 * 翻译块按段落分别编码，记忆按「摘要 + 正文分段」编码，取两边向量的最大余弦作为相关度。
 */
import { splitTextForEmbedding } from 'src/utils/embedding-text-segments';
import { EVAL_CHUNKS, EVAL_MEMORIES, EVAL_SEARCH_QUERIES } from './dataset';
import { CURRENT_MODEL, EvalEmbedder, type EvalModel } from './embedder';

/**
 * 能用项目当前的 Transformers.js 直接跑的候选模型。
 *
 * 2026-11 的实测（块→记忆 recall@8 / AUC / 搜索第一条正确，共 16 条查询）：
 *   bekko-embedding-v1-a25m（现用，190 MiB）   87% / 0.919 / 14
 *   bekko-embedding-v1-a8m                     82% / 0.902 / 14
 *   multilingual-e5-small (q8)                 79% / 0.900 / 16
 *   harrier-oss-v1-270m (q4, 196 MiB)          88% / 0.947 / 15   推理约慢 3 倍，需要指令前缀
 *   embeddinggemma-2 (q4, 166 MiB)             82% / 0.896 / 12   需要 Transformers.js 4.4 预览版
 * 后两个要用 AutoModel 或预览版运行时，没有放进下面的列表。
 */
const CANDIDATE_MODELS: EvalModel[] = [
  CURRENT_MODEL,
  { key: 'bekko-a8m', repo: 'hotchpotch/bekko-embedding-v1-a8m', dtype: 'fp32', pooling: 'mean' },
  {
    key: 'me5-small-q8',
    repo: 'Xenova/multilingual-e5-small',
    dtype: 'q8',
    pooling: 'mean',
    queryPrefix: 'query: ',
    documentPrefix: 'passage: ',
  },
];

const cosine = (a: Float32Array, b: Float32Array) =>
  a.reduce((sum, value, index) => sum + value * b[index]!, 0);
const quantile = (values: number[], p: number) =>
  [...values].sort((a, b) => a - b)[Math.min(values.length - 1, Math.floor(values.length * p))]!;

async function evaluateModel(model: EvalModel): Promise<void> {
  const embedder = new EvalEmbedder(model);
  const started = performance.now();
  const memoryVectors = new Map<string, Float32Array[]>();
  let segmentCount = 0;
  for (const memory of EVAL_MEMORIES) {
    const segments = [memory.summary, ...splitTextForEmbedding(memory.content)];
    segmentCount += segments.length;
    memoryVectors.set(memory.id, await embedder.embed(segments, 'document'));
  }
  const rank = async (texts: string[]) => {
    const queries = await embedder.embed(texts, 'query');
    segmentCount += texts.length;
    return EVAL_MEMORIES.map((memory) => ({
      id: memory.id,
      score: Math.max(
        ...memoryVectors.get(memory.id)!.flatMap((vector) => queries.map((q) => cosine(vector, q))),
      ),
    })).sort((a, b) => b.score - a.score);
  };

  const gold: number[] = [];
  const other: number[] = [];
  let goldCount = 0;
  let recalled = 0;
  let aucPairs = 0;
  let aucWins = 0;
  for (const chunk of EVAL_CHUNKS) {
    const ranked = await rank(chunk.text.split('\n').filter((line) => line.trim().length > 0));
    const goldScores = ranked.filter((item) => chunk.gold.includes(item.id));
    const otherScores = ranked.filter(
      (item) => !chunk.gold.includes(item.id) && !chunk.optional.includes(item.id),
    );
    ranked.forEach((item, index) => {
      if (!chunk.gold.includes(item.id)) return;
      goldCount += 1;
      if (index < 8) recalled += 1;
    });
    gold.push(...goldScores.map((item) => item.score));
    other.push(...otherScores.map((item) => item.score));
    for (const g of goldScores) {
      for (const o of otherScores) {
        aucPairs += 1;
        if (g.score > o.score) aucWins += 1;
      }
    }
  }

  let reciprocal = 0;
  let top1 = 0;
  for (const item of EVAL_SEARCH_QUERIES) {
    const ranked = await rank([item.query]);
    const position = ranked.findIndex((entry) => item.gold.includes(entry.id));
    reciprocal += 1 / (position + 1);
    if (position === 0) top1 += 1;
  }
  embedder.save();
  const elapsed = performance.now() - started;
  console.log(
    `${model.key.padEnd(20)} 块→记忆 recall@8 ${((recalled / goldCount) * 100).toFixed(0)}%  AUC ${(aucWins / aucPairs).toFixed(3)}  gold p10/p50 ${quantile(gold, 0.1).toFixed(2)}/${quantile(gold, 0.5).toFixed(2)}  other p90/p99 ${quantile(other, 0.9).toFixed(2)}/${quantile(other, 0.99).toFixed(2)}  | 搜索 top1 ${top1}/${EVAL_SEARCH_QUERIES.length} MRR ${(reciprocal / EVAL_SEARCH_QUERIES.length).toFixed(2)}  | ${(elapsed / segmentCount).toFixed(0)} ms/段`,
  );
}

if (import.meta.main) {
  const keys = process.argv.slice(2);
  for (const model of CANDIDATE_MODELS.filter(
    (item) => keys.length === 0 || keys.includes(item.key),
  )) {
    try {
      await evaluateModel(model);
    } catch (error) {
      console.log(
        `${model.key.padEnd(20)} 失败: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
}
