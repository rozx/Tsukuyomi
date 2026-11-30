/**
 * 评测用的嵌入器：在 Node / Bun 里用 Transformers.js 跑真实模型，向量按「模型 + 文本」缓存到磁盘。
 * 与应用里的 embedding-runtime 用同一套约定（pooling、L2 归一化、是否加任务前缀）。
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export interface EvalModel {
  /** 评测报告里的名称 */
  key: string;
  repo: string;
  dtype: string;
  pooling: 'mean' | 'cls' | 'last_token';
  /** 模型约定的任务前缀；没有约定的留空 */
  queryPrefix?: string;
  documentPrefix?: string;
}

const CACHE_ROOT = process.env.EMBEDDING_EVAL_CACHE ?? join(tmpdir(), 'tsukuyomi-embedding-eval');

type Extractor = (
  input: string[],
  options: Record<string, unknown>,
) => Promise<{ data: Float32Array; dims: number[] }>;

function normalize(vector: Float32Array): Float32Array {
  let norm = 0;
  for (const value of vector) norm += value * value;
  norm = Math.sqrt(norm);
  if (norm === 0) return vector;
  return vector.map((value) => value / norm);
}

export class EvalEmbedder {
  private extractor: Extractor | null = null;
  private readonly cache = new Map<string, number[]>();
  private readonly cacheFile: string;
  private dirty = false;

  constructor(readonly model: EvalModel) {
    mkdirSync(join(CACHE_ROOT, 'vectors'), { recursive: true });
    this.cacheFile = join(CACHE_ROOT, 'vectors', `${model.key}.json`);
    if (existsSync(this.cacheFile)) {
      const stored = JSON.parse(readFileSync(this.cacheFile, 'utf8')) as Record<string, number[]>;
      for (const [key, value] of Object.entries(stored)) this.cache.set(key, value);
    }
  }

  private async load(): Promise<Extractor> {
    if (this.extractor) return this.extractor;
    const transformers = await import('@huggingface/transformers');
    transformers.env.cacheDir = join(CACHE_ROOT, 'models');
    const pipeline = transformers.pipeline as unknown as (
      task: string,
      model: string,
      options: Record<string, unknown>,
    ) => Promise<Extractor>;
    this.extractor = await pipeline('feature-extraction', this.model.repo, {
      dtype: this.model.dtype,
    });
    return this.extractor;
  }

  private key(text: string, task: 'query' | 'document'): string {
    return createHash('sha1').update(`${task}\n${text}`).digest('hex');
  }

  async embed(texts: string[], task: 'query' | 'document'): Promise<Float32Array[]> {
    const prefix = (task === 'query' ? this.model.queryPrefix : this.model.documentPrefix) ?? '';
    const missing = [...new Set(texts)].filter((text) => !this.cache.has(this.key(text, task)));
    if (missing.length > 0) {
      const extractor = await this.load();
      for (let start = 0; start < missing.length; start += 4) {
        const batch = missing.slice(start, start + 4);
        const output = await extractor(
          batch.map((text) => prefix + text),
          { pooling: this.model.pooling, normalize: false },
        );
        const width = output.dims[output.dims.length - 1]!;
        batch.forEach((text, index) => {
          const vector = normalize(output.data.slice(index * width, (index + 1) * width));
          this.cache.set(this.key(text, task), Array.from(vector));
        });
        this.dirty = true;
      }
    }
    return texts.map((text) => Float32Array.from(this.cache.get(this.key(text, task))!));
  }

  save(): void {
    if (!this.dirty) return;
    writeFileSync(this.cacheFile, JSON.stringify(Object.fromEntries(this.cache)));
    this.dirty = false;
  }
}

export const CURRENT_MODEL: EvalModel = {
  key: 'bekko-a25m',
  repo: 'hotchpotch/bekko-embedding-v1-a25m',
  dtype: 'fp32',
  pooling: 'mean',
};
