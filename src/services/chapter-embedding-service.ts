/**
 * ChapterEmbeddingService — 章节级多向量嵌入
 *
 * 职责:
 * - 切 chunk(按段落边界,目标 ~100 字符)
 * - 原文作为语义输入，原文+目标译文保留在关键词与预览文本中
 * - 为每章额外生成一条 `kind: 'title'` chunk(章节标题 + 首段,截到 300 字),
 *   附带独立原标题、跨段摘录及其向量，支持同书记忆梗概
 * - 调 EmbeddingService.embedBatch 生成向量(content + title 按最多八条分批)
 * - 原子替换 chapter-embeddings store 中该章节的所有 chunk(按 kind 分别清旧)
 * - 提供 queryChapters 做混合检索:语义置信度 + RRF 排名和关键词排名融合,
 *   章节语义取标题、摘要与正文的最大值，用户可开启本地交叉编码器精排
 *
 * 存储布局:
 * - store: `chapter-embeddings`
 * - key: `${chapterId}:${kind}:${chunkIndex}`(v11+;v10 旧 key `${chapterId}:${chunkIndex}` 已 migrate)
 * - indexes: `by-chapterId` / `by-bookId`
 *
 * 同步:
 * - 不参与 Gist 上传;新设备通过 EmbeddingQueue 的 backlog 扫描本地重算
 */

import {
  extractOverview,
  linkedSummaries,
  matchesChapterTitle,
  type LinkedSummary,
} from './chapter-overview';
import { addMemoryChangeListener } from './memory-cache';
import { chapterSubqueries, distinctPhrases } from './chapter-search-intents';
import {
  LocalReranker,
  rankPassageEvidence,
  blendPassageScore,
  type RankDiagnostics,
  type EventDirection,
} from './local-reranker';
import { getDB } from 'src/utils/indexed-db';
import type { TsukuyomiDB } from 'src/utils/indexed-db';
import type { IDBPDatabase, IDBPTransaction } from 'idb';
import type { AppLocale } from 'src/models/locale';
import { RERANK_QUERY_LIMIT } from 'src/models/local-reranker';
import { getLanguageTranslation, getNameTranslation } from './localization/selection';
import { hashString } from 'src/utils/content-hash';
import { LocalizedError } from 'src/utils/localized-error';
import { normalizeChapterLanguages } from './localization/normalize';
import { cosineSimilarity } from 'src/utils/cosine-similarity';
import type { Chapter, Novel, Paragraph } from 'src/models/novel';
import type { ChapterEmbedding, ChapterEmbeddingKind } from 'src/models/chapter-embedding';
import { EmbeddingService, MODEL_ID, MODEL_VERSION } from 'src/services/embedding-service';
import { rerankChapterParagraphs } from './chapter-search-reranking';
import { lookupChapterBookFromDB, loadBookMetaFromDB } from 'src/utils/chapter-book-lookup';
import {
  calculateNormalizedRrfScores,
  calculateQueryKeywordScore,
  calculateSemanticConfidenceScores,
  SEMANTIC_CONFIDENCE_FULL,
  extractQueryUnits,
  isIdentifierUnit,
} from 'src/services/memory-scoring';
import type { Memory } from 'src/models/memory';

/**
 * 把任意 (summary, content) 对包成 calculateQueryKeywordScore 需要的最小 Memory 形态。
 * memory-scoring 里的部分匹配逻辑只读这两个字段,其它字段不会被触碰。
 *
 * `properNouns` 传入时,每个 query unit 命中且在该集合里 → 命中分乘以 PROPER_NOUN_BOOST。
 */
function kwOnText(
  query: string,
  summary: string,
  content: string,
  properNouns?: Set<string>,
  idfWeights?: Map<string, number>,
): number {
  const fakeMem = { summary, content } as Pick<Memory, 'summary' | 'content'> as Memory;
  const options: {
    properNouns?: Set<string>;
    boost: number;
    identifierBoost: number;
    idfWeights?: Map<string, number>;
  } = {
    boost: PROPER_NOUN_BOOST,
    identifierBoost: IDENTIFIER_BOOST,
  };
  if (properNouns) options.properNouns = properNouns;
  if (idfWeights) options.idfWeights = idfWeights;
  return calculateQueryKeywordScore(query, fakeMem, options);
}

/**
 * 在线 IDF:对 query 的每个 unit,统计它在全书 chunks(content + title)snippet 里
 * 出现在多少**不同章节**中,然后按 `log((N+1)/(df+1)) / log(N+1)` 归一化到 [0, 1]。
 *
 * - 稀有 unit(`新据点` 在 1 章) → idf 接近 1 → 在打分时拿 2× boost
 * - 常见 unit(`阿莉亚` 在 40 章里都有) → idf 接近 0 → 仅 0.5× 弱化权重
 * - 这是**数据驱动**的加权,比固定 properNoun boost 鲁棒:角色名在很多章出现时
 *   不会被误抬到压制场景细节词的程度
 *
 * 使用 snippet(前 200 字)而非全文计算 df:精度有损但成本低,且 snippet 已是章节
 * 的代表性片段。chunks 在 queryChapters 早就加载过,这里零额外 IO。
 *
 * Identifier unit(数字 / 圈号 / 罗马数字)不计入 IDF — 它们走 IDENTIFIER_BOOST,
 * 优先级最高且语义和频率无关。
 */
export function computeQueryUnitIdf(
  query: string,
  chunks: ChapterEmbedding[],
): Map<string, number> {
  const result = new Map<string, number>();
  const units = extractQueryUnits(query);
  if (units.length === 0 || chunks.length === 0) return result;

  // 按 chapterId 聚合 snippet,避免同章多 chunk 重复计 df
  const chapterSnippets = new Map<string, string>();
  for (const c of chunks) {
    const prev = chapterSnippets.get(c.chapterId) ?? '';
    chapterSnippets.set(c.chapterId, prev + '\n' + (c.textSnippet ?? '').toLowerCase());
  }
  const totalChapters = chapterSnippets.size;
  if (totalChapters === 0) return result;

  const denom = Math.log(totalChapters + 1);
  const seen = new Set<string>();
  for (const unit of units) {
    if (seen.has(unit)) continue;
    seen.add(unit);
    if (isIdentifierUnit(unit)) continue; // identifier 走 IDENTIFIER_BOOST,不掺和

    let df = 0;
    for (const snippet of chapterSnippets.values()) {
      if (snippet.includes(unit)) df += 1;
    }
    const idf = Math.log((totalChapters + 1) / (df + 1)) / denom;
    result.set(unit, Math.min(1, Math.max(0, idf)));
  }
  return result;
}

/**
 * 抽取 query 里的 identifier units(用 memory-scoring 的 isIdentifierUnit 同款判定)。
 * 用于 queryChapters 的 mismatch 惩罚:命中后看候选章节标题是否含全部 identifier。
 *
 * 注意:这里复用 memory-scoring 内部的 unit 抽取规则(CJK / ALPHA / IDENTIFIER 三类),
 * 但只筛出 identifier 类。因 extractQueryUnits 没有 export,此处独立实现一份规则匹配。
 * 保持两边正则一致是契约 — 单测会覆盖。
 */
const QUERY_IDENTIFIER_RUN_GLOBAL =
  /[\u2460-\u24ff\u2160-\u217f]|[0-9]+|[〇一二三四五六七八九十百千]+/g;
function extractIdentifiersFromQuery(query: string): string[] {
  if (!query) return [];
  const lower = query.toLowerCase();
  const out: string[] = [];
  for (const m of lower.matchAll(QUERY_IDENTIFIER_RUN_GLOBAL)) {
    const unit = m[0];
    // “第三皇女”“三人”中的数字不是章号。只认独立数字、序号符号和带单位的章节编号。
    if (/^[0-9〇一二三四五六七八九十百千]+$/u.test(unit)) {
      const prefix = lower.slice(0, m.index);
      const suffix = lower.slice(m.index + unit.length);
      if (
        !/^[章話话卷回節节部篇]/u.test(suffix) &&
        (/[\p{L}\p{N}]$/u.test(prefix) || /^[\p{L}\p{N}]/u.test(suffix))
      )
        continue;
    }
    if (isIdentifierUnit(unit)) out.push(unit);
  }
  return out;
}

/**
 * 章节检索的别名索引 — 从 Novel 的 terminologies 和 characterSettings(后者带 aliases)
 * 提取出"专名集合"和"同义词组列表"。
 *
 * - `properNouns`: 全部 lowercase 的专名(用于 keyword 打分时的 unit-level 加权)
 * - `aliasGroups`: 每个术语 / 角色一组,组内成员互为同义词(中文 ↔ 日文 ↔ aliases),
 *   query 时只要任一成员出现就把整组其它成员追加到 query,实现跨语言归一
 *
 * 实现细节:
 * - 长度 < 2 的 unit 不入专名表(单字噪声大,且 extractQueryUnits 也忽略它们)
 * - 同一字符串可能作为多组的成员(罕见但可能,如人名重名)— 都加进 properNouns 没问题;
 *   alias 扩展时同义组通过 group 级别去重,不会无限扩张
 * - 全部 lowercase 与 memory-scoring 内部一致(extractQueryUnits 也 lowercase)
 */
export interface BookAliasIndex {
  properNouns: Set<string>;
  aliasGroups: string[][];
}

export function buildBookAliasIndex(
  book: Novel | null | undefined,
  language: AppLocale = book?.targetLanguage ?? 'zh-CN',
): BookAliasIndex {
  const properNouns = new Set<string>();
  const aliasGroups: string[][] = [];
  if (!book) return { properNouns, aliasGroups };

  const addToGroup = (group: Set<string>, raw: string | undefined | null): void => {
    const v = (raw ?? '').trim().toLowerCase();
    if (v.length < 2) return;
    group.add(v);
    properNouns.add(v);
  };

  for (const term of book.terminologies ?? []) {
    const group = new Set<string>();
    addToGroup(group, term?.name);
    addToGroup(group, getNameTranslation(term, language)?.translation);
    if (group.size > 0) aliasGroups.push([...group]);
  }
  for (const ch of book.characterSettings ?? []) {
    const group = new Set<string>();
    addToGroup(group, ch?.name);
    addToGroup(group, getNameTranslation(ch, language)?.translation);
    for (const a of ch?.aliases ?? []) {
      addToGroup(group, a?.name);
      addToGroup(group, getNameTranslation(a, language)?.translation);
    }
    if (group.size > 0) aliasGroups.push([...group]);
  }

  return { properNouns, aliasGroups };
}

/**
 * 别名扩展:对原始 query 字面包含任一组成员 → 把该组其它成员追加到 query 末尾(空格分隔)。
 *
 * 例:query "莉莉花园在等谁" + group ["莉莉花园", "リリーガーデン"] →
 *   "莉莉花园在等谁 リリーガーデン"
 *
 * 这样 splitCompoundQuery + extractQueryUnits 在打分时会把 "リリーガーデン" 也算作一个
 * unit,从而命中只含日文形态的章节 chunk。原 query 形态不被破坏(子句拆分仍走原路径)。
 */
export function expandQueryWithAliases(query: string, index: BookAliasIndex): string {
  if (!query || index.aliasGroups.length === 0) return query;
  const lower = query.toLowerCase();
  const additions = new Set<string>();
  for (const group of index.aliasGroups) {
    let hit: string | null = null;
    for (const member of group) {
      if (lower.includes(member)) {
        hit = member;
        break;
      }
    }
    if (hit === null) continue;
    for (const member of group) {
      if (member === hit) continue;
      if (lower.includes(member)) continue;
      additions.add(member);
    }
  }
  if (additions.size === 0) return query;
  return `${query} ${[...additions].join(' ')}`;
}

/**
 * 目标 chunk 字符数(不会破坏段落)。
 *
 * Round 8 恢复 100 字 — 实书对比显示 200 字会把多个短对话场景合并后稀释，
 * 导致跨语言查询漏掉正确章节；100 字能保留更精确的场景语义与预览定位。
 *
 * 单段超过 100 字仍独占 chunk(原逻辑保留),长描述段落不会被截断。
 */
export const CHUNK_TARGET_CHARS = 100;
/**
 * Chunk 布局版本 — 章节专用,与 EmbeddingService.MODEL_VERSION 拼接成
 * `CHAPTER_MODEL_VERSION`,作为 chapter-embeddings 的 staleness 标识。
 *
 * 改 chunking 策略(目标字符数 / 切分规则)→ 必须 bump 此版本号,触发 backlog
 * 全量重嵌(同一向量空间,但 chunk 内容边界变了,旧记录的"哪段在哪 chunk"失效)。
 *
 * 与 MODEL_VERSION 分离的目的:memory 也用 MODEL_VERSION,但 memory 没有 chunking
 * 概念。chapter chunking 改动不应触发 memory 重嵌。
 */
const CHAPTER_CHUNK_LAYOUT_VERSION = 'cs100-overview-v3';
const PREVIOUS_VERSION = MODEL_VERSION + '@cs100-source-v2';
/**
 * 章节嵌入实际使用的版本号 = MODEL_VERSION + chunking version。
 * `writeChunksForChapter` 写入此值;`queryChapters` / `findChaptersNeedingEmbedding`
 * 比对此值判定 stale。
 */
export const CHAPTER_MODEL_VERSION = `${MODEL_VERSION}@${CHAPTER_CHUNK_LAYOUT_VERSION}`;

/**
 * 单一事实源 — 判定一条 chapter chunk 是否 stale(model 与当前 CHAPTER_MODEL_VERSION 不一致)。
 *
 * 集中写在这里,避免 `c.model === CHAPTER_MODEL_VERSION` 这种比对在 queryChapters /
 * findChaptersNeedingEmbedding / Panel 三处独立漂移。改 chunking 策略 → 只动
 * CHAPTER_MODEL_VERSION,所有调用方自动跟上。
 */
function isChapterChunkStale(chunk: ChapterEmbedding): boolean {
  return chunk.model !== CHAPTER_MODEL_VERSION || !chunk.targetLanguage || !chunk.inputSignature;
}
/** preview 前缀长度(给 query_chapter 返回用) */
export const PREVIEW_CHARS = 200;
const CHAPTER_EMBED_BATCH_SIZE = 8;
/** title chunk 嵌入输入字符上限(标题 + 首段拼接后截断) */
export const TITLE_INPUT_MAX_CHARS = 300;
/** title chunk 永远只有一条,chunkIndex 固定为 0 */
export const TITLE_CHUNK_INDEX = 0;

// ===== 混合打分参数 =====
// embedding 可用时语义必须是主信号；关键词仅用于纠正近邻排序和精确字面命中。
/** 章节级 semantic 在最终 total 中的权重 */
const CHAPTER_SEMANTIC_WEIGHT = 0.85;
/** 章节级 keyword 在最终 total 中的权重 */
const CHAPTER_KEYWORD_WEIGHT = 0.15;
// Bekko 的整书跨语言情节相似度低于 GTE。只校准主动章节搜索，仍保留批内对比度
// 和绝对质量门槛；自动记忆注入继续使用原有保守校准。
const IS_BEKKO_MODEL = MODEL_ID === 'hotchpotch/bekko-embedding-v1-a25m';
const CHAPTER_SEMANTIC_CALIBRATION = IS_BEKKO_MODEL ? { floor: 0.18, full: 0.45 } : undefined;
/** 初排和融合均未达标的弱相对命中不返回，避免任何 query 都硬凑出 5 个章节。 */
const CHAPTER_QUERY_MIN_SCORE = IS_BEKKO_MODEL ? 0.25 : 0.45;
/** 明确字面命中可越过总分阈值，确保语义无区分度时仍能用关键词兜底。 */
const KEYWORD_FALLBACK_FLOOR = 0.5;
/** content_top_k_mean 取前 K 个 content chunk 的均值,K = min(CONTENT_TOP_K, 实际数量) */
const CONTENT_TOP_K = 3;
/**
 * Content 通道融合权重 — content_semantic = α × content_max + (1-α) × content_top_k_mean
 *
 * 为什么不用 max(content_max, content_top_k_mean)?
 *   同一章内 top_k_mean ≤ max,max 通道里 top_k_mean 永远不可能胜出 → "整章相关"
 *   信号被埋没。改用线性融合让 top_k_mean 有实际权重。
 *
 * α = 0.85 明确偏向 max,避免长章节里的单个强场景被其它 chunk 稀释；
 * 仍保留 0.15 给 top_k_mean,用于同分附近提升"整章中等命中"的章节。
 */
const CONTENT_MAX_BLEND_ALPHA = 0.85;
/**
 * 专名命中加权系数。query unit 出现在书的专名表(terminologies + characterSettings + aliases
 * 双语)里时,该 unit 的命中分乘以此系数(再 clamp 到 [0, 1])。让"夏洛特"、"莉莉花园"
 * 这类强信号词比"马车"、"森林"这类泛词权重更高。
 *
 * 2.0 是经验值:足够把"全是泛词"的命中和"含一两个专名"的命中分开,但不会把
 * 单个专名命中放大到完全压制其它信号(clamp [0,1] 兜底)。
 */
const PROPER_NOUN_BOOST = 2.0;
/**
 * Identifier(章节序号 / 卷号:阿拉伯数字、中文数字、圈号 ①-⑳、罗马数字 Ⅰ-Ⅹ)
 * 命中加权系数。比专名更强,因为 identifier 通常表示用户想精确命中某一章。
 *
 * 配合 IDENTIFIER_MISMATCH_PENALTY 使用:identifier 命中时大幅加分,反之大幅减分。
 */
const IDENTIFIER_BOOST = 3.0;
/**
 * 当 query 含 identifier 但候选章节标题(含卷标题)缺该 identifier 时,
 * 整章 total score 乘以此系数(强降权但不归零,留给"用户记错章号"等模糊场景兜底)。
 *
 * 0.3 经验值:足够让"83 星天 ⑥" 类 query 把"星天 ⑤"压到正确"星天 ⑥"之下,
 * 又不会硬过滤掉所有非完美匹配。
 */
const IDENTIFIER_MISMATCH_PENALTY = 0.3;
/**
 * IDF 加权下界 — 即便单元出现在每一章(idf=0),也保留 IDF_FLOOR 的最低权重
 * 而不是把命中分压到 0;同时 1.0 + (1 - IDF_FLOOR) × idf 让最稀有单元 (idf=1) 拿
 * 默认 2.0× boost(等同原 PROPER_NOUN_BOOST)。
 *
 * 实施在 [memory-scoring.ts] 内:`multiplier = 0.5 + 1.5 × idf`,即 IDF_FLOOR = 0.5。
 * 这里只放注释说明数值含义;memory-scoring 才是事实源。
 */
const IDF_FLOOR_FOR_DOC = 0.5;

/**
 * IDB 复合 key 工厂。集中在一处避免多处手写出错。
 * v11 后所有新写入都用复合 key;v10 旧 key 已在 upgrade 里 migrate。
 */
function chunkKey(chapterId: string, kind: ChapterEmbeddingKind, chunkIndex: number): string {
  return `${chapterId}:${kind}:${chunkIndex}`;
}

/**
 * 拼装 title chunk 的嵌入输入:`[章] ${标题}\n\n${首段}`,截断到 TITLE_INPUT_MAX_CHARS。
 *
 * - 跳过空白段落,从第一个非空段开始取
 * - 章节无非空段 → 返回 null(调用方 skip 这条 chunk)
 * - 标题为空/纯空白 → 只用首段(无 `[章]` 前缀)
 * - 截断在字符级别;嵌入模型对截断鲁棒,首段一般 < 300 字
 */
export function composeTitleChunkInput(
  chapterTitle: string,
  paragraphs: Paragraph[],
): string | null {
  const firstParagraph = paragraphs.find((p) => (p.text ?? '').trim().length > 0);
  if (!firstParagraph) return null;
  const firstText = (firstParagraph.text ?? '').trim();
  const title = (chapterTitle ?? '').trim();
  const composed = title ? `[章] ${title}\n\n${firstText}` : firstText;
  if (composed.length <= TITLE_INPUT_MAX_CHARS) return composed;
  return composed.slice(0, TITLE_INPUT_MAX_CHARS);
}

export interface ChapterChunkDraft {
  chunkIndex: number;
  text: string; // 用于 embed 的输入文本
  snippet: string; // 原文+目标译文前 200 字,用于关键词与 preview
}

export interface ChapterQueryMatch {
  chapter_id: string;
  title: string;
  score: number;
  preview: string;
}

/**
 * 把一个段落转成 "原文\n译文" 文本。
 * - 译文为空时只返回原文。
 * - 两端 trim 但保留段内空白。
 */
function paragraphToText(p: Paragraph, language: AppLocale): string {
  const original = (p.text ?? '').trim();
  const translation = (getLanguageTranslation(p, language)?.translation ?? '').trim();
  if (!original && !translation) return '';
  if (!translation) return original;
  if (!original) return translation;
  return `${original}\n${translation}`;
}

/**
 * 按段落边界累积字符数,目标 ~CHUNK_TARGET_CHARS 切块。
 * 语义输入和边界只依据原文，避免已译章节的双语文本挤压未译章节的跨语言召回。
 * 译文继续参与关键词检索和预览；只有原文缺失时才用目标译文作为语义输入。
 * - 单段超过目标时独占一个 chunk(不切段)。
 * - 空段落被跳过(不贡献字符数、不进 chunk)。
 */
export function splitChapterIntoChunks(
  paragraphs: Paragraph[],
  language: AppLocale = 'zh-CN',
): ChapterChunkDraft[] {
  const chunks: ChapterChunkDraft[] = [];
  let buffer: string[] = [];
  let snippetBuffer: string[] = [];
  let bufferChars = 0;

  const flush = () => {
    if (buffer.length === 0) return;
    const joined = buffer.join('\n\n').trim();
    if (!joined) {
      buffer = [];
      snippetBuffer = [];
      bufferChars = 0;
      return;
    }
    chunks.push({
      chunkIndex: chunks.length,
      text: joined,
      snippet: snippetBuffer.join('\n\n').trim().slice(0, PREVIEW_CHARS),
    });
    buffer = [];
    snippetBuffer = [];
    bufferChars = 0;
  };

  for (const p of paragraphs) {
    const snippetPiece = paragraphToText(p, language);
    const piece = (p.text ?? '').trim() || snippetPiece;
    if (!piece) continue;

    // 单段超大时独占一块:先把 buffer 冲掉,再独立成块
    if (piece.length >= CHUNK_TARGET_CHARS && buffer.length === 0) {
      chunks.push({
        chunkIndex: chunks.length,
        text: piece,
        snippet: snippetPiece.slice(0, PREVIEW_CHARS),
      });
      continue;
    }

    // 当前段若会让 buffer 超过目标,先冲掉再放入
    if (bufferChars + piece.length >= CHUNK_TARGET_CHARS && buffer.length > 0) {
      flush();
    }
    buffer.push(piece);
    snippetBuffer.push(snippetPiece);
    bufferChars += piece.length;
  }
  flush();
  return chunks;
}

/** queryChapters 内部聚合：按 chapterId 汇总 title / content 两路的原始余弦与预览片段 */
interface ChapterAgg {
  chapterId: string;
  titleSemantic: number;
  summary: string;
  summarySemantic: number;
  contentSemantics: number[];
  contentSnippets: Array<{ score: number; snippet: string; sourceText: string }>;
  rewrite?: { query: string; original: string; source: string };
  titleSnippet: string;
}

/** 计算 query 与每个 chunk 的原始余弦；跨章节的校准在章节聚合完成后进行。 */
function computeRawCosines(
  chunks: ChapterEmbedding[],
  queryVec: Float32Array | number[],
): number[] {
  return chunks.map((c) => cosineSimilarity(queryVec, c.vector));
}

/** 按 chapterId 聚合 chunks：title 与 content 保留原始语义分，避免全池 z-score 制造伪高分。 */
function aggregateChunksByChapter(
  chunks: ChapterEmbedding[],
  rawCosines: number[],
  sourceTexts: Map<string, string>,
  queryVec: Float32Array,
  summaries: Map<string, LinkedSummary>,
): Map<string, ChapterAgg> {
  const byChapter = new Map<string, ChapterAgg>();
  for (let i = 0; i < chunks.length; i++) {
    const c = chunks[i]!;
    const raw = rawCosines[i]!;
    let agg = byChapter.get(c.chapterId);
    if (!agg) {
      agg = {
        chapterId: c.chapterId,
        titleSemantic: 0,
        summary: '',
        summarySemantic: 0,
        contentSemantics: [],
        contentSnippets: [],
        titleSnippet: '',
      };
      byChapter.set(c.chapterId, agg);
    }
    if (c.kind === 'title') {
      agg.titleSemantic = Math.max(
        agg.titleSemantic,
        raw,
        cosineSimilarity(queryVec, c.overview?.titleVector),
      );
      const linked = summaries.get(c.chapterId);
      agg.summary = linked?.summary ?? c.overview?.summary ?? '';
      agg.summarySemantic = cosineSimilarity(queryVec, linked?.vector ?? c.overview?.summaryVector);
      if (!agg.titleSnippet) agg.titleSnippet = c.textSnippet;
    } else {
      agg.contentSemantics.push(raw);
      agg.contentSnippets.push({
        score: raw,
        snippet: c.textSnippet,
        sourceText: sourceTexts.get(chunkKey(c.chapterId, c.kind, c.chunkIndex)) ?? '',
      });
    }
  }
  return byChapter;
}

/** 从 book.volumes 建章节 ID → 标题 / 卷标题的反向查找表 */
function buildChapterTitleLookups(
  book: Novel | null | undefined,
  language: AppLocale,
): {
  chapterTitleLookup: Map<string, string>;
  originalTitles: Map<string, string>;
  volumeTitleLookup: Map<string, string>;
} {
  const chapterTitleLookup = new Map<string, string>();
  const originalTitles = new Map<string, string>();
  const volumeTitleLookup = new Map<string, string>();
  if (!book?.volumes) return { chapterTitleLookup, volumeTitleLookup, originalTitles };
  for (const v of book.volumes) {
    const volumeTitle =
      typeof v.title === 'string'
        ? v.title
        : (getNameTranslation(v.title, language)?.translation ?? v.title.original);
    for (const ch of v.chapters || []) {
      const title =
        typeof ch.title === 'string'
          ? ch.title
          : (getNameTranslation(ch.title, language)?.translation ?? ch.title.original);
      chapterTitleLookup.set(ch.id, title);
      originalTitles.set(ch.id, typeof ch.title === 'string' ? ch.title : ch.title.original);
      volumeTitleLookup.set(ch.id, volumeTitle);
    }
  }
  return { chapterTitleLookup, volumeTitleLookup, originalTitles };
}

/** content 通道：融合 max 与 top-K mean；semantic = max(title, content_semantic) */
function computeChapterSemanticScore(agg: ChapterAgg): number {
  if (agg.contentSemantics.length === 0) return agg.titleSemantic;
  const contentMax = Math.max(...agg.contentSemantics);
  const sortedDesc = [...agg.contentSemantics].sort((a, b) => b - a);
  const k = Math.min(CONTENT_TOP_K, sortedDesc.length);
  const contentTopKMean = sortedDesc.slice(0, k).reduce((a, b) => a + b, 0) / k;
  const contentSemantic =
    CONTENT_MAX_BLEND_ALPHA * contentMax + (1 - CONTENT_MAX_BLEND_ALPHA) * contentTopKMean;
  return Math.max(agg.titleSemantic, contentSemantic);
}

/**
 * title / content 是两个互补的字面检索面，加总后截到 1；正文命中不再被固定折损。
 */
function computeChapterKeywordScore(
  agg: ChapterAgg,
  chapterTitle: string,
  volumeTitle: string,
  expandedQuery: string,
  properNouns: Set<string> | undefined,
  idfWeights: Map<string, number> | undefined,
): number {
  const titleKwInput = `${chapterTitle} ${volumeTitle}`.trim();
  const titleKw = titleKwInput
    ? kwOnText(expandedQuery, titleKwInput, '', properNouns, idfWeights)
    : 0;
  let contentKw = 0;
  for (const cs of agg.contentSnippets) {
    const score = kwOnText(expandedQuery, '', cs.snippet, properNouns, idfWeights);
    if (score > contentKw) contentKw = score;
  }
  const summaryKw = agg.summary
    ? kwOnText(expandedQuery, '', agg.summary, properNouns, idfWeights)
    : 0;
  return Math.min(1, titleKw + Math.max(summaryKw, contentKw));
}

/**
 * Identifier mismatch 惩罚：query 含 identifier 但候选标题缺任一 → total × PENALTY。
 */
function applyIdentifierPenalty(
  total: number,
  queryIdentifiers: string[],
  chapterTitle: string,
  volumeTitle: string,
): number {
  if (queryIdentifiers.length === 0) return total;
  const titleHay = `${chapterTitle} ${volumeTitle}`.toLowerCase();
  const allMatched = queryIdentifiers.every((id) => titleHay.includes(id));
  return allMatched ? total : total * IDENTIFIER_MISMATCH_PENALTY;
}

function bestContent(agg: ChapterAgg) {
  return agg.contentSnippets.reduce<ChapterAgg['contentSnippets'][number] | undefined>(
    (best, item) => (!best || item.score > best.score ? item : best),
    undefined,
  );
}

/** preview：最高得分的 content snippet；无 content chunk 时退回 title snippet */
function pickChapterPreview(agg: ChapterAgg): string {
  return bestContent(agg)?.snippet ?? agg.titleSnippet;
}

function collectChapterCandidates(
  snapshot: ChapterQuerySnapshot,
  language: AppLocale,
  query: string,
  queryVec: Float32Array,
) {
  const { book, chunks, sourceTexts } = snapshot;
  // ===== Pass 1:全池 raw cosine =====
  const rawCosines = computeRawCosines(chunks, queryVec);

  // ===== Pass 2:按 chapterId 聚合 — 先收缩到章节粒度，再做跨章节排名 =====
  const byChapter = aggregateChunksByChapter(
    chunks,
    rawCosines,
    sourceTexts,
    queryVec,
    snapshot.summaries,
  );

  // ===== 标题 / 卷标题 + 别名 / Identifier / IDF =====
  // 直接从 IndexedDB 加载 book 元数据,避免 import stores/books 形成循环依赖
  const { chapterTitleLookup, volumeTitleLookup, originalTitles } = buildChapterTitleLookups(
    book,
    language,
  );
  const aliasIndex = buildBookAliasIndex(book, language);
  const expandedQuery = expandQueryWithAliases(query, aliasIndex);
  const properNouns = aliasIndex.properNouns.size > 0 ? aliasIndex.properNouns : undefined;
  // 用原 query 抽 identifier,避免别名扩展污染
  const queryIdentifiers = extractIdentifiersFromQuery(query);
  // 用扩展后的 query 抽 IDF unit,让同义词拿到正确权重
  const idfWeights = computeQueryUnitIdf(expandedQuery, chunks);
  const idfWeightsToPass = idfWeights.size > 0 ? idfWeights : undefined;

  // ===== Pass 3:先计算每章原始信号 =====
  const candidates: Array<{
    agg: ChapterAgg;
    title: string;
    volumeTitle: string;
    semanticRaw: number;
    keywordRaw: number;
  }> = [];
  for (const agg of byChapter.values()) {
    const chapterTitle = chapterTitleLookup.get(agg.chapterId) ?? '';
    const volumeTitle = volumeTitleLookup.get(agg.chapterId) ?? '';
    candidates.push({
      agg,
      title: chapterTitle,
      volumeTitle,
      semanticRaw: Math.max(agg.summarySemantic, computeChapterSemanticScore(agg)),
      keywordRaw: computeChapterKeywordScore(
        agg,
        chapterTitle,
        volumeTitle,
        expandedQuery,
        properNouns,
        idfWeightsToPass,
      ),
    });
  }

  return { candidates, originalTitles, queryIdentifiers };
}

interface ChapterQueryOptions {
  subqueries?: unknown;
  contrast?: unknown;
  /** 只有显式 false 才会跳过本次交叉编码器，true 仍服从本机偏好。 */
  rerank?: boolean;
  report?: (diagnostics: ChapterSearchDiagnostics) => void;
  /** 仅供诊断界面和浏览器评测对同一批候选重放，工具参数不暴露调权入口。 */
  evaluateFusion?: (rankAt: (cap: number) => string[]) => void;
}

export interface ChapterSearchDiagnostics extends RankDiagnostics {
  candidateCount: number;
  rerankerCandidates: number;
  subqueryCount: number;
  fusionWeight: number;
  ranks: Array<{
    initialRank: number;
    rerankRank: number | null;
    direction?: EventDirection | null;
  }>;
}

export function createChapterDiagnostics(): ChapterSearchDiagnostics {
  return {
    candidateCount: 0,
    rerankerCandidates: 0,
    rerankerExecuted: false,
    rerankerApplied: false,
    fallbackReason: 'empty',
    subqueryCount: 0,
    fusionWeight: 0,
    ranks: [],
  };
}

function rankChapters(
  query: string,
  { candidates, originalTitles, queryIdentifiers }: ReturnType<typeof collectChapterCandidates>,
  refined = new Map<string, number>(),
) {
  const semanticRawValues = candidates.map(
    (candidate) => refined.get(candidate.agg.chapterId) ?? candidate.semanticRaw,
  );
  const semanticRanks = calculateNormalizedRrfScores(semanticRawValues);
  const semanticConfidences = calculateSemanticConfidenceScores(
    semanticRawValues,
    CHAPTER_SEMANTIC_CALIBRATION,
  );
  const keywordRanks = calculateNormalizedRrfScores(
    candidates.map((candidate) => (candidate.keywordRaw > 0 ? candidate.keywordRaw : null)),
  );

  return candidates
    .map((candidate, index) => {
      const semantic = (semanticRanks[index] ?? 0) * (semanticConfidences[index] ?? 0);
      const keyword = candidate.keywordRaw * (keywordRanks[index] ?? 0);
      const total = applyIdentifierPenalty(
        CHAPTER_SEMANTIC_WEIGHT * semantic + CHAPTER_KEYWORD_WEIGHT * keyword,
        queryIdentifiers,
        candidate.title,
        candidate.volumeTitle,
      );
      const original = originalTitles.get(candidate.agg.chapterId) ?? '';
      const exact =
        matchesChapterTitle(original, query) || matchesChapterTitle(candidate.title, query);
      return { candidate, original, exact, score: exact ? 1 : total };
    })
    .sort((a, b) => Number(b.exact) - Number(a.exact) || b.score - a.score);
}
type ChapterRankItem = ReturnType<typeof rankChapters>[number];

/** 整句缺少证据时，只接受能直接命中标题的子查询。 */
function supportedSubqueries(parts: string[], pool: ChapterRankItem[]) {
  if (!parts.length || (pool[0]?.score ?? 0) >= CHAPTER_QUERY_MIN_SCORE) return parts;
  return parts.filter((part) =>
    pool.some(
      (item) =>
        matchesChapterTitle(item.original, part) || matchesChapterTitle(item.candidate.title, part),
    ),
  );
}

async function supplementChapters(
  query: string,
  parts: string[],
  pool: ChapterRankItem[],
  snapshot: ChapterQuerySnapshot,
  language: AppLocale,
) {
  const vectors = await EmbeddingService.embedBatch(parts, 'query').catch(() => []);
  let rewrite: string | undefined;
  for (const [i, part] of parts.entries()) {
    const vector = vectors[i];
    if (!vector) continue;
    const ranked = rankChapters(part, collectChapterCandidates(snapshot, language, part, vector));
    const best = ranked[0];
    if (!best || best.score < CHAPTER_QUERY_MIN_SCORE) continue;
    if (parts.length === 1) {
      rewrite = part;
      // 一次改写仍在问同一件事，按章节等权融合两次检索的证据。
      const byId = new Map(ranked.map((x) => [x.candidate.agg.chapterId, x]));
      for (const item of pool) {
        const match = byId.get(item.candidate.agg.chapterId);
        if (!match) continue;
        item.score = (item.score + match.score) / 2;
        const source = bestContent(match.candidate.agg)?.sourceText;
        if (source && match.score >= CHAPTER_QUERY_MIN_SCORE) {
          item.candidate.agg.rewrite = { query: part, original: query, source };
        }
      }
    } else {
      // 并列目标彼此独立，只补充各自首选，不让另一主题的低分抵消它。
      const leader = pool.find((x) => x.candidate.agg.chapterId === best.candidate.agg.chapterId);
      if (leader) leader.score = Math.max(leader.score, 0.9 * best.score);
    }
  }
  pool.sort((a, b) => b.score - a.score);
  return rewrite;
}

/** 为两种表述各留一半空间，短句未用完的预算让给另一句。 */
function chapterRerankQuery(query: string, rewrite?: string) {
  if (!rewrite) return query;
  const budget = RERANK_QUERY_LIMIT - 1;
  const reserved = Math.min(rewrite.length, Math.floor(budget / 2));
  const original = query.slice(0, budget - reserved);
  return original + '\n' + rewrite.slice(0, budget - original.length);
}

/** 精确查询受保护。返回本轮是否等待额外推理，供调用方复核快照。 */
async function applyChapterIntentsAndRerank(
  query: string,
  pool: ChapterRankItem[],
  hasIdentifier: boolean,
  options: ChapterQueryOptions,
  snapshot: ChapterQuerySnapshot,
  language: AppLocale,
  diagnostics: ChapterSearchDiagnostics,
) {
  diagnostics.candidateCount = Math.min(24, pool.length);
  if (pool[0]?.exact || hasIdentifier) {
    diagnostics.fallbackReason = pool[0]?.exact ? 'exact_title' : 'identifier';
    return { needsRecheck: false, fusion: null };
  }
  const parts = supportedSubqueries(chapterSubqueries(query, options.subqueries), pool);
  diagnostics.subqueryCount = parts.length;
  const rewrite = parts.length
    ? await supplementChapters(query, parts, pool, snapshot, language)
    : undefined;
  if (options.rerank === false || !LocalReranker.enabled) {
    diagnostics.fallbackReason = options.rerank === false ? 'disabled_by_request' : 'disabled';
    return { needsRecheck: parts.length > 0, fusion: null };
  }
  diagnostics.fallbackReason = null;
  const fusion = await refineChapterPool(
    chapterRerankQuery(query, rewrite),
    pool,
    snapshot.summaries,
    diagnostics,
    parts.length ? undefined : options.contrast,
  );
  return { needsRecheck: true, fusion };
}

/** 仅在入选章节里补找改写独有的连续原文线索，缺少字面锚点时沿用改写语义首选。 */
function rewritePassage(agg: ChapterAgg, primary: string): string {
  const rewrite = agg.rewrite;
  if (!rewrite) return '';
  const anchors = distinctPhrases(rewrite.query, primary);
  if (!anchors.length) return rewrite.source;
  // 两种表述共有的写法优先，其次保留改写向量命中的证据。
  const sources = [rewrite.source, ...agg.contentSnippets.map((item) => item.sourceText)];
  const shared = anchors.filter((anchor) => rewrite.original.includes(anchor));
  for (const anchor of shared) {
    const source = sources.find((text) => text.includes(anchor));
    if (source) return aroundAnchor(source, anchor);
  }
  for (const source of sources) {
    for (const anchor of anchors) if (source.includes(anchor)) return aroundAnchor(source, anchor);
  }
  return rewrite.source;
}

function aroundAnchor(source: string, anchor: string) {
  const start = Math.max(0, Math.min(source.indexOf(anchor) - 48, source.length - 110));
  return source.slice(start, start + 110);
}

/** 改写常命中学习或试验片段。复用已有分块，正文与梗概共用 300 字符预算。 */
function chapterPassage({ candidate, original, score }: ChapterRankItem) {
  const { agg, title } = candidate;
  const heading = original && original !== title ? original + ' / ' + title : title;
  const snippet = bestContent(agg);
  const body = (snippet?.sourceText || snippet?.snippet || '').slice(0, 160);
  const extra = rewritePassage(agg, snippet?.sourceText ?? '').slice(0, 160);
  const normalized = (value: string) => value.replace(/\s/gu, '');
  const summary = agg.summary.slice(0, 140);
  const parts = [heading.slice(0, 64)];
  if (extra && !normalized(summary + '\n' + body).includes(normalized(extra))) {
    parts.push(summary.slice(0, 80), extra.slice(0, 110), body.slice(0, 110));
  } else {
    parts.push(summary, normalized(summary).includes(normalized(body)) ? '' : body);
  }
  return { text: parts.filter(Boolean).join('\n'), score };
}

/** 24 章中取综合排名和摘要排名的并集，最多 8 章进入交叉编码器。 */
async function refineChapterPool(
  query: string,
  pool: ChapterRankItem[],
  summaries: ReadonlyMap<string, LinkedSummary>,
  diagnostics: ChapterSearchDiagnostics,
  contrast?: unknown,
) {
  const candidates = pool
    .slice(0, 24)
    .filter((item) => item.score > 0 || item.candidate.semanticRaw > 0.18);
  if (candidates.length < 2) {
    diagnostics.fallbackReason = 'insufficient_candidates';
    return null;
  }
  const summaryLeaders = candidates
    .filter((x) => x.candidate.agg.summarySemantic > 0.18)
    .sort((a, b) => b.candidate.agg.summarySemantic - a.candidate.agg.summarySemantic)
    .slice(0, 3);
  const selected = [
    ...new Set([...candidates.slice(0, 5), ...summaryLeaders, ...candidates]),
  ].slice(0, 8);
  diagnostics.rerankerCandidates = selected.length;
  const evidence = await rankPassageEvidence(query, selected.map(chapterPassage), {
    diagnostics,
    contrast,
    excerptOnly: !selected.some(({ candidate }) => summaries.has(candidate.agg.chapterId)),
    // 模型只看到部分章节。全书任一强命中或子查询都保留原有弱证据回退。
    rejectLowRelevance:
      diagnostics.subqueryCount === 0 &&
      pool.every(
        ({ candidate, score }) =>
          score < CHAPTER_SEMANTIC_WEIGHT &&
          candidate.semanticRaw <
            (CHAPTER_SEMANTIC_CALIBRATION?.full ?? SEMANTIC_CONFIDENCE_FULL) &&
          candidate.keywordRaw < KEYWORD_FALLBACK_FLOOR,
      ),
  });
  if (!evidence) return null;
  return {
    scale: evidence.scale,
    directions:
      evidence.directions &&
      new Map(selected.map((item, i) => [item.candidate, evidence.directions![i]!])),
    ranks: new Map(selected.map((item, i) => [item, evidence.ranks[i]!])),
  };
}

const CHAPTER_FUSION_CAP = 0.45;
type ChapterFusion = Awaited<ReturnType<typeof refineChapterPool>>;

/** 初排池保持原序。实际检索和评测重放共享过滤、稳定排序和截断。 */
function chapterPage(pool: ChapterRankItem[], fusion: ChapterFusion, limit: number, cap: number) {
  const weight = fusion ? cap * fusion.scale : 0;
  const rows = pool
    .map((item, i) => {
      const rank = fusion?.ranks.get(item) ?? null;
      const score =
        fusion && rank !== null
          ? blendPassageScore(item.score, rank, fusion.ranks.size, weight)
          : item.score;
      return {
        candidate: item.candidate,
        score,
        initialScore: item.score,
        initialRank: i + 1,
        rerankRank: rank,
      };
    })
    .filter(
      // 精排末位的相对分恒为零，不能据此否决初排已经充分的证据。
      ({ score, initialScore, candidate }) =>
        Math.max(initialScore, score) >= CHAPTER_QUERY_MIN_SCORE ||
        candidate.keywordRaw >= KEYWORD_FALLBACK_FLOOR,
    );
  if (fusion) rows.sort((a, b) => b.score - a.score);
  return { weight, rows: rows.slice(0, Math.max(1, limit)) };
}

interface ChapterInputState {
  originalTitle: string;
  targetLanguage: AppLocale;
  serialized: string;
  semanticSerialized: string;
  batchInputs: string[];
  contentDrafts: ChapterChunkDraft[];
  titleInput: string | null;
  titleSnippet: string | null;
}
interface ChapterInputSnapshot extends ChapterInputState {
  inputSignature: string;
  semanticSignature: string;
}

export type ChapterCacheReconcileResult = 'empty' | 'fresh' | 'refreshed' | 'needs-embed';

export interface BookChapterInspection {
  /** 可嵌入（非空）的章节 ID 列表（按书内卷章顺序） */
  embeddableChapterIds: string[];
  /** 空章节 ID 列表（无非空正文段落） */
  emptyChapterIds: string[];
  /** 缓存完全新鲜的章节 ID 列表 */
  freshChapterIds: string[];
  /** 语义向量可复用、仅需原地刷新语言/片段元数据的章节 ID 列表 */
  refreshableChapterIds: string[];
  /** 已有缓存但模型/语义/结构过期、需要重算的章节 ID 列表 */
  staleChapterIds: string[];
  /** 无任何缓存且非空、需要首次计算的章节 ID 列表 */
  missingChapterIds: string[];
}

export interface BookChapterEmbeddingStats {
  embedded: number;
  total: number;
  stale: number;
}

/** 从同一数据库快照构造实际输入；事务中只做同步计算。 */
function chapterInputState(
  book: Novel | undefined | null,
  chapterId: string,
  record: { content: string } | undefined,
  language: AppLocale = book?.targetLanguage ?? 'zh-CN',
  knownChapter?: Chapter,
): ChapterInputState | null {
  const chapter =
    knownChapter ??
    book?.volumes
      ?.flatMap((volume) => volume.chapters ?? [])
      .find((value) => value.id === chapterId);
  if (!chapter) return null;
  const paragraphs = normalizeChapterLanguages(
    record ? JSON.parse(record.content) : (chapter.content ?? []),
  );
  const originalTitle = typeof chapter.title === 'string' ? chapter.title : chapter.title.original;
  const targetTitle =
    typeof chapter.title === 'string'
      ? ''
      : (getNameTranslation(chapter.title, language)?.translation ?? '');
  const contentDrafts = splitChapterIntoChunks(paragraphs, language);
  const titleInput = composeTitleChunkInput(originalTitle, paragraphs);
  const titleSnippet = composeTitleChunkInput(
    [originalTitle, targetTitle].filter(Boolean).join('\n'),
    paragraphs,
  );
  const batchInputs = [
    ...contentDrafts.map((draft) => draft.text),
    ...(titleInput ? [titleInput] : []),
  ];
  return {
    originalTitle: originalTitle.trim(),
    targetLanguage: language,
    // 译文虽然不参与语义编码，变化后仍须刷新关键词、预览和提交时的输入校验。
    serialized: JSON.stringify({
      language,
      batchInputs,
      contentSnippets: contentDrafts.map((draft) => draft.snippet),
      titleSnippet,
    }),
    // 纯语义输入：只依赖原文切块与原始标题，用于译文或目标语言变化时原地复用向量。
    semanticSerialized: JSON.stringify(batchInputs),
    batchInputs,
    contentDrafts,
    titleInput,
    titleSnippet,
  };
}

async function computeSnapshot(state: ChapterInputState): Promise<ChapterInputSnapshot> {
  const [inputSignature, semanticSignature] = await Promise.all([
    hashString(state.serialized),
    hashString(state.semanticSerialized),
  ]);
  return { ...state, inputSignature, semanticSignature };
}

async function loadChapterInput(
  bookId: string,
  chapterId: string,
  language?: AppLocale,
): Promise<ChapterInputSnapshot | null> {
  const db = await getDB();
  const tx = db.transaction(['books', 'chapter-contents'], 'readonly');
  const [book, record] = await Promise.all([
    tx.objectStore('books').get(bookId),
    tx.objectStore('chapter-contents').get(chapterId),
  ]);
  await tx.done;
  const state = chapterInputState(book, chapterId, record, language);
  return state ? computeSnapshot(state) : null;
}

type ChapterChunkEvaluation = 'empty' | 'missing' | 'fresh' | 'refreshable' | 'stale';

/** 检查已有 chunk 的 kind 与 chunkIndex 布局是否与当前章节输入完全一致。 */
function hasCompleteChunkLayout(
  rows: ChapterEmbedding[],
  snapshot: Pick<ChapterInputState, 'contentDrafts' | 'titleInput'>,
): boolean {
  const contentSeen = new Set<number>();
  let titleCount = 0;
  for (const row of rows) {
    if (row.kind === 'content') {
      if (row.chunkIndex < 0 || row.chunkIndex >= snapshot.contentDrafts.length) return false;
      if (contentSeen.has(row.chunkIndex)) return false;
      contentSeen.add(row.chunkIndex);
    } else if (row.kind === 'title') {
      if (row.chunkIndex !== TITLE_CHUNK_INDEX) return false;
      titleCount += 1;
    } else {
      return false;
    }
  }
  const expectTitle = Boolean(snapshot.titleInput);
  return contentSeen.size === snapshot.contentDrafts.length && titleCount === (expectTitle ? 1 : 0);
}

// v2 的分块、标题+首段与签名算法保持不变；升级只补缺失的两路输入。
function reusablePreviousRows(rows: ChapterEmbedding[], snapshot: ChapterInputSnapshot) {
  return (
    rows.length > 0 &&
    hasCompleteChunkLayout(rows, snapshot) &&
    rows.every(
      (row) =>
        row.model === PREVIOUS_VERSION &&
        row.vector.length > 0 &&
        row.semanticSignature === snapshot.semanticSignature,
    )
  );
}

type ChapterVector = Pick<
  ChapterEmbedding,
  'kind' | 'chunkIndex' | 'vector' | 'overview' | 'textSnippet'
>;

/** 原标题、摘录都由源输入确定。沿用 v2 签名，只用布局版本标记新增的向量。 */
function planChapterVectors(snapshot: ChapterInputSnapshot, previous: ChapterEmbedding[]) {
  const { contentDrafts, titleInput, titleSnippet } = snapshot;
  const reuse = reusablePreviousRows(previous, snapshot);
  const inputs = reuse ? [] : contentDrafts.map((d) => d.text);
  const title = titleInput ? snapshot.originalTitle.slice(0, TITLE_INPUT_MAX_CHARS) : '';
  const summary = titleInput ? extractOverview(contentDrafts.map((d) => d.text)) : '';
  const titleIndex = title ? inputs.push(title) - 1 : -1;
  const summaryIndex = summary ? inputs.push(summary) - 1 : -1;
  if (titleInput && !reuse) inputs.push(titleInput);
  // 必须完整还原同一份布局。任何缺失都在写事务之前失败，保留上一版缓存。
  function build(vectors: Array<Float32Array | null>) {
    const contentVectors = new Map<number, number[]>();
    const oldTitle = previous.find((row) => row.kind === 'title');
    if (reuse)
      for (const row of previous)
        if (row.kind === 'content') contentVectors.set(row.chunkIndex, row.vector);
    const chunks: ChapterVector[] = contentDrafts.map(({ chunkIndex, snippet }, i) => ({
      kind: 'content',
      chunkIndex,
      textSnippet: snippet,
      vector: reuse ? contentVectors.get(chunkIndex)! : Array.from(vectors[i]!),
    }));
    if (titleInput) {
      const chunk: ChapterVector = {
        kind: 'title',
        chunkIndex: TITLE_CHUNK_INDEX,
        vector: reuse ? oldTitle!.vector : Array.from(vectors.at(-1)!),
        textSnippet: (titleSnippet ?? titleInput).slice(0, PREVIEW_CHARS),
      };
      if (summaryIndex >= 0) {
        chunk.overview = { summary, summaryVector: Array.from(vectors[summaryIndex]!) };
        if (titleIndex >= 0) chunk.overview.titleVector = Array.from(vectors[titleIndex]!);
      }
      chunks.push(chunk);
    }
    return chunks;
  }
  return { inputs, build };
}

/** 评估单章 chunk 相对当前快照的真实状态（存量无 semanticSignature 且 inputSignature 匹配仍判 fresh）。 */
function evaluateChapterChunks(
  rows: ChapterEmbedding[],
  snapshot: ChapterInputSnapshot,
): ChapterChunkEvaluation {
  if (snapshot.batchInputs.length === 0) return 'empty';
  if (rows.length === 0) return 'missing';
  const layoutValid = hasCompleteChunkLayout(rows, snapshot);
  if (
    layoutValid &&
    rows.every(
      (row) =>
        !isChapterChunkStale(row) &&
        row.targetLanguage === snapshot.targetLanguage &&
        row.inputSignature === snapshot.inputSignature,
    )
  ) {
    return 'fresh';
  }
  if (
    layoutValid &&
    rows.every(
      (row) =>
        row.model === CHAPTER_MODEL_VERSION &&
        row.semanticSignature === snapshot.semanticSignature &&
        row.vector.length > 0,
    )
  ) {
    return 'refreshable';
  }
  return 'stale';
}

/** 在已开启的 readwrite 事务内，保留既有向量原地刷新语言、预览片段与签名。 */
async function refreshChapterMetadataInTx(
  tx: ChapterCacheTransaction,
  rows: ChapterEmbedding[],
  snapshot: ChapterInputSnapshot,
  now: number,
): Promise<void> {
  const store = tx.objectStore('chapter-embeddings');
  const titleText = (snapshot.titleSnippet ?? snapshot.titleInput ?? '').slice(0, PREVIEW_CHARS);
  for (const row of rows) {
    const textSnippet =
      row.kind === 'title' ? titleText : (snapshot.contentDrafts[row.chunkIndex]?.snippet ?? '');
    const updated: ChapterEmbedding = {
      ...row,
      textSnippet,
      targetLanguage: snapshot.targetLanguage,
      inputSignature: snapshot.inputSignature,
      semanticSignature: snapshot.semanticSignature,
      updatedAt: now,
    };
    await store.put(updated, chunkKey(row.chapterId, row.kind, row.chunkIndex));
  }
}

const CHAPTER_INSPECT_BATCH = 50;

interface LoadedChapterReconcileEntry {
  id: string;
  state: ChapterInputState | null;
  rows: ChapterEmbedding[];
}

interface PendingReconcileDelete {
  id: string;
  snapshot: ChapterInputSnapshot | null;
  result: 'empty' | 'needs-embed';
}

async function loadBookChapterStatesAndRows(
  db: IDBPDatabase<TsukuyomiDB>,
  bookId: string,
  ids: string[],
): Promise<LoadedChapterReconcileEntry[]> {
  const tx = db.transaction(CHAPTER_CACHE_STORES, 'readonly');
  const book = await tx.objectStore('books').get(bookId);
  const chapterMap = new Map<string, Chapter>();
  for (const v of book?.volumes ?? []) {
    for (const ch of v.chapters ?? []) {
      chapterMap.set(ch.id, ch);
    }
  }
  const contentStore = tx.objectStore('chapter-contents');
  const chunkIndex = tx.objectStore('chapter-embeddings').index('by-chapterId');
  const loaded: LoadedChapterReconcileEntry[] = [];
  for (let offset = 0; offset < ids.length; offset += CHAPTER_INSPECT_BATCH) {
    const slice = ids.slice(offset, offset + CHAPTER_INSPECT_BATCH);
    const [records, rowGroups] = await Promise.all([
      Promise.all(slice.map((id) => contentStore.get(id))),
      Promise.all(slice.map((id) => chunkIndex.getAll(id) as Promise<ChapterEmbedding[]>)),
    ]);
    for (let i = 0; i < slice.length; i++) {
      const id = slice[i]!;
      const knownChapter = chapterMap.get(id);
      const state = knownChapter
        ? chapterInputState(book, id, records[i], undefined, knownChapter)
        : null;
      loaded.push({ id, state, rows: rowGroups[i] ?? [] });
    }
  }
  await tx.done;
  return loaded;
}

async function classifyReconcilePlan(
  loaded: LoadedChapterReconcileEntry[],
  deleteStale: boolean,
  results: Map<string, ChapterCacheReconcileResult>,
): Promise<{
  toRefresh: Array<{ id: string; snapshot: ChapterInputSnapshot }>;
  toDelete: PendingReconcileDelete[];
}> {
  const toRefresh: Array<{ id: string; snapshot: ChapterInputSnapshot }> = [];
  const toDelete: PendingReconcileDelete[] = [];

  for (let offset = 0; offset < loaded.length; offset += CHAPTER_INSPECT_BATCH) {
    const slice = loaded.slice(offset, offset + CHAPTER_INSPECT_BATCH);
    await Promise.all(
      slice.map(async ({ id, state, rows }) => {
        if (!state || state.batchInputs.length === 0) {
          if (rows.length > 0) toDelete.push({ id, snapshot: null, result: 'empty' });
          else results.set(id, 'empty');
          return;
        }
        if (rows.length === 0) {
          results.set(id, 'needs-embed');
          return;
        }
        const snapshot = await computeSnapshot(state);
        const evaluation = evaluateChapterChunks(rows, snapshot);
        if (evaluation === 'fresh') results.set(id, 'fresh');
        else if (evaluation === 'refreshable') toRefresh.push({ id, snapshot });
        else if (deleteStale && !reusablePreviousRows(rows, snapshot))
          toDelete.push({ id, snapshot, result: 'needs-embed' });
        else results.set(id, 'needs-embed');
      }),
    );
  }
  return { toRefresh, toDelete };
}

async function isDeleteStillValid(
  tx: ChapterCacheTransaction,
  bookId: string,
  item: PendingReconcileDelete,
): Promise<boolean> {
  if (item.snapshot) {
    return inputStillCurrent(tx, bookId, item.id, item.snapshot);
  }
  const [curBook, curRecord] = await Promise.all([
    tx.objectStore('books').get(bookId),
    tx.objectStore('chapter-contents').get(item.id),
  ]);
  const curState = chapterInputState(curBook, item.id, curRecord);
  return !curState || curState.batchInputs.length === 0;
}

async function deleteChapterRowsInTx(
  tx: ChapterCacheTransaction,
  chapterId: string,
): Promise<boolean> {
  let deleted = false;
  let cursor = await tx
    .objectStore('chapter-embeddings')
    .index('by-chapterId')
    .openCursor(chapterId);
  while (cursor) {
    await cursor.delete();
    deleted = true;
    cursor = await cursor.continue();
  }
  return deleted;
}

/**
 * 在写事务内按当前行重新评估：已新鲜则保留，可刷新则原地刷新元数据；仍过期时返回 null。
 * 读阶段之后后台嵌入可能已写回匹配当前输入的新向量，写入前必须以事务内的行为准。
 */
async function settleCurrentRowsInTx(
  tx: ChapterCacheTransaction,
  chapterId: string,
  snapshot: ChapterInputSnapshot,
  now: number,
): Promise<'fresh' | 'refreshed' | null> {
  const rows = (await tx
    .objectStore('chapter-embeddings')
    .index('by-chapterId')
    .getAll(chapterId)) as ChapterEmbedding[];
  const evaluation = evaluateChapterChunks(rows, snapshot);
  if (evaluation === 'fresh') return 'fresh';
  if (evaluation !== 'refreshable') return null;
  await refreshChapterMetadataInTx(tx, rows, snapshot, now);
  return 'refreshed';
}

async function applyReconcileWrites(
  db: IDBPDatabase<TsukuyomiDB>,
  bookId: string,
  toRefresh: Array<{ id: string; snapshot: ChapterInputSnapshot }>,
  toDelete: PendingReconcileDelete[],
  results: Map<string, ChapterCacheReconcileResult>,
): Promise<string[]> {
  const fallbackIds: string[] = [];
  const writeTx = db.transaction(CHAPTER_CACHE_STORES, 'readwrite');
  const now = Date.now();
  let mutated = false;

  for (const item of toRefresh) {
    const settled = (await inputStillCurrent(writeTx, bookId, item.id, item.snapshot))
      ? await settleCurrentRowsInTx(writeTx, item.id, item.snapshot, now)
      : null;
    if (!settled) {
      fallbackIds.push(item.id);
      continue;
    }
    if (settled === 'refreshed') mutated = true;
    results.set(item.id, settled);
  }

  for (const item of toDelete) {
    if (!(await isDeleteStillValid(writeTx, bookId, item))) {
      fallbackIds.push(item.id);
      continue;
    }
    const settled = item.snapshot
      ? await settleCurrentRowsInTx(writeTx, item.id, item.snapshot, now)
      : null;
    if (settled) {
      if (settled === 'refreshed') mutated = true;
      results.set(item.id, settled);
      continue;
    }
    if (await deleteChapterRowsInTx(writeTx, item.id)) {
      mutated = true;
    }
    results.set(item.id, item.result);
  }

  await writeTx.done;
  if (mutated) {
    invalidateQuerySnapshot(db, bookId);
  }
  return fallbackIds;
}

interface ChapterQuerySnapshot {
  book: Novel | undefined;
  revision: number | undefined;
  chunks: ChapterEmbedding[];
  sourceTexts: Map<string, string>;
  summaries: Map<string, LinkedSummary>;
  hasUnavailableInput: boolean;
}
function snapshotChanged(snapshot: ChapterQuerySnapshot, current: ChapterQuerySnapshot) {
  const { book, chunks } = snapshot;
  return (
    current.revision !== snapshot.revision ||
    current.book?.targetLanguage !== book?.targetLanguage ||
    String(current.book?.lastEdited) !== String(book?.lastEdited) ||
    current.chunks.length !== chunks.length ||
    current.chunks.some((row, index) => {
      const previous = chunks[index];
      return (
        row.chapterId !== previous?.chapterId ||
        row.kind !== previous?.kind ||
        row.chunkIndex !== previous?.chunkIndex ||
        // 同一模型和输入重算只改变向量时间戳，旧快照仍可用于本次查询。
        row.inputSignature !== previous?.inputSignature
      );
    })
  );
}

interface CachedChapterQuery {
  revision: number;
  promise: Promise<ChapterQuerySnapshot>;
}
// 只保留最近查询的书籍/目标，避免多部长篇小说的完整向量同时常驻。
const QUERY_SNAPSHOT_LIMIT = 1;
const querySnapshots = new WeakMap<IDBPDatabase<TsukuyomiDB>, Map<string, CachedChapterQuery>>();
let activeQueryDatabase: IDBPDatabase<TsukuyomiDB> | undefined;
let cacheChannel: BroadcastChannel | undefined;

/** 派生向量不递增书籍修订号，通过通知同步其他窗口的缓存失效。 */
function chapterCacheChannel(): BroadcastChannel | undefined {
  if (cacheChannel) return cacheChannel;
  try {
    if (typeof window === 'undefined' || !window.BroadcastChannel) return undefined;
    cacheChannel = new window.BroadcastChannel('tsukuyomi:chapter-embedding-cache');
    cacheChannel.onmessage = (event: MessageEvent<unknown>) => {
      const notice = event.data as { bookId?: unknown } | null;
      if (activeQueryDatabase && typeof notice?.bookId === 'string') {
        invalidateQuerySnapshot(activeQueryDatabase, notice.bookId, false);
      }
    };
  } catch {
    // 无跨窗口通道时仍可使用本窗口缓存。
  }
  return cacheChannel;
}

addMemoryChangeListener(({ detail }) => {
  if (activeQueryDatabase && detail.action === 'embedding-updated')
    invalidateQuerySnapshot(activeQueryDatabase, detail.bookId);
});

function invalidateQuerySnapshot(
  db: IDBPDatabase<TsukuyomiDB>,
  bookId: string,
  broadcast = true,
): void {
  const cache = querySnapshots.get(db);
  for (const key of cache?.keys() ?? []) {
    if (key.startsWith(`${bookId}:`)) cache!.delete(key);
  }
  if (broadcast) {
    try {
      chapterCacheChannel()?.postMessage({ bookId });
    } catch {
      /* 不影响已提交的向量。 */
    }
  }
}

/** 书籍修订号与快照来自同一事务；派生向量写入另行失效，数据库重建自然隔离缓存。 */
async function loadQuerySnapshot(bookId: string, language: AppLocale) {
  const db = await getDB();
  activeQueryDatabase = db;
  chapterCacheChannel();
  const tx = db.transaction(
    ['books', 'chapter-contents', 'chapter-embeddings', 'book-revisions', 'memories'],
    'readonly',
  );
  const revision = await tx.objectStore('book-revisions').get(bookId);
  let cache = querySnapshots.get(db);
  if (!cache) {
    cache = new Map();
    querySnapshots.set(db, cache);
  }
  const key = `${bookId}:${language}:${CHAPTER_MODEL_VERSION}`;
  const cached = cache.get(key);
  if (revision && cached?.revision === revision.revision) {
    cache.delete(key);
    cache.set(key, cached);
    await tx.done;
    return cached.promise;
  }
  const promise = buildQuerySnapshot(tx, bookId, language, revision?.revision);
  // 旧数据库没有修订记录时不缓存，保持历史数据读路径的完整校验。
  if (revision) {
    const entry = { revision: revision.revision, promise };
    cache.set(key, entry);
    if (cache.size > QUERY_SNAPSHOT_LIMIT) cache.delete(cache.keys().next().value!);
    const discard = () => {
      if (cache.get(key) === entry) cache.delete(key);
    };
    void promise.then((snapshot) => {
      if (!snapshot.chunks.length) discard();
    }, discard);
  }
  return promise;
}

type QuerySnapshotTransaction = IDBPTransaction<
  TsukuyomiDB,
  ['books', 'chapter-contents', 'chapter-embeddings', 'book-revisions', 'memories'],
  'readonly'
>;

async function buildQuerySnapshot(
  tx: QuerySnapshotTransaction,
  bookId: string,
  language: AppLocale,
  revision: number | undefined,
): Promise<ChapterQuerySnapshot> {
  const [book, rows, memories] = await Promise.all([
    tx.objectStore('books').get(bookId),
    tx.objectStore('chapter-embeddings').index('by-bookId').getAll(bookId),
    tx.objectStore('memories').index('by-bookId').getAll(bookId),
  ]);
  const inputs = new Map<string, ChapterInputState>();
  const chapters = book?.volumes?.flatMap((volume) => volume.chapters ?? []) ?? [];
  const records = await Promise.all(
    chapters.map((chapter) => tx.objectStore('chapter-contents').get(chapter.id)),
  );
  const explicitContentIds = new Set<string>();
  for (const [index, chapter] of chapters.entries()) {
    const record = records[index];
    if (record !== undefined) explicitContentIds.add(chapter.id);
    const state = chapterInputState(book, chapter.id, record, language, chapter);
    if (state) inputs.set(chapter.id, state);
  }
  await tx.done;
  const signatures = new Map(
    await Promise.all(
      [...inputs].map(async ([id, state]) => [id, await hashString(state.serialized)] as const),
    ),
  );
  const chunks = rows.filter(
    (row) =>
      (!isChapterChunkStale(row) || row.model === PREVIOUS_VERSION) &&
      row.targetLanguage === language &&
      row.inputSignature === signatures.get(row.chapterId),
  );
  const hasExplicitEmptyContent = (chapterId: string) =>
    explicitContentIds.has(chapterId) && (inputs.get(chapterId)?.batchInputs.length ?? 0) === 0;
  return {
    book,
    revision,
    summaries: linkedSummaries(memories),
    chunks,
    // 复用同一事务中已校验的原文，不额外加载候选章节，也不混入目标译文做段落编码。
    sourceTexts: new Map(
      chunks.map((row) => [
        chunkKey(row.chapterId, row.kind, row.chunkIndex),
        row.kind === 'content'
          ? (inputs.get(row.chapterId)?.contentDrafts[row.chunkIndex]?.text ?? '')
          : '',
      ]),
    ),
    hasUnavailableInput:
      [...inputs.values()].some((input) => input.batchInputs.length > 0) ||
      rows.some((row) => !hasExplicitEmptyContent(row.chapterId)),
  };
}

const CHAPTER_CACHE_STORES = ['books', 'chapter-contents', 'chapter-embeddings'] as const;
type ChapterCacheTransaction = IDBPTransaction<
  TsukuyomiDB,
  typeof CHAPTER_CACHE_STORES,
  'readwrite'
>;
async function inputStillCurrent(
  tx: ChapterCacheTransaction,
  bookId: string,
  chapterId: string,
  snapshot: ChapterInputSnapshot,
): Promise<boolean> {
  const [book, record] = await Promise.all([
    tx.objectStore('books').get(bookId),
    tx.objectStore('chapter-contents').get(chapterId),
  ]);
  return chapterInputState(book, chapterId, record)?.serialized === snapshot.serialized;
}

export class ChapterEmbeddingService {
  /** 读取单章的所有 chunk(按 chunkIndex 升序) */
  static async getChunksForChapter(chapterId: string): Promise<ChapterEmbedding[]> {
    if (!chapterId) return [];
    try {
      const db = await getDB();
      const tx = db.transaction('chapter-embeddings', 'readonly');
      const index = tx.store.index('by-chapterId');
      const rows = (await index.getAll(chapterId)) as ChapterEmbedding[];
      rows.sort((a, b) => a.chunkIndex - b.chunkIndex);
      return rows;
    } catch (error) {
      console.warn(`[ChapterEmbeddingService] getChunksForChapter(${chapterId}) 失败:`, error);
      return [];
    }
  }

  /** 读取整本书的所有 chunk */
  static async getChunksForBook(bookId: string): Promise<ChapterEmbedding[]> {
    if (!bookId) return [];
    try {
      const db = await getDB();
      const tx = db.transaction('chapter-embeddings', 'readonly');
      const index = tx.store.index('by-bookId');
      return (await index.getAll(bookId)) as ChapterEmbedding[];
    } catch (error) {
      console.warn('[ChapterEmbeddingService] getChunksForBook 失败:', bookId, error);
      return [];
    }
  }

  /** 删除单章的全部 chunk */
  static async deleteChunksForChapter(chapterId: string): Promise<void> {
    if (!chapterId) return;
    try {
      const db = await getDB();
      const tx = db.transaction('chapter-embeddings', 'readwrite');
      const index = tx.store.index('by-chapterId');
      const affectedBooks = new Set<string>();
      let cursor = await index.openCursor(chapterId);
      while (cursor) {
        affectedBooks.add(cursor.value.bookId);
        await cursor.delete();
        cursor = await cursor.continue();
      }
      await tx.done;
      for (const bookId of affectedBooks) invalidateQuerySnapshot(db, bookId);
    } catch (error) {
      console.warn(`[ChapterEmbeddingService] deleteChunksForChapter(${chapterId}) 失败:`, error);
    }
  }

  /**
   * 原子替换单章的 chunk 集合。先按 kind 清除旧 chunk,再写入新 chunk。
   * 使用同一事务保证原子性。
   *
   * - `chunks` 必须包含 `kind`(`'content' | 'title'`)
   * - 同一事务内只清除"本次写入涉及的 kind"对应的旧 chunk —— 这样如果调用方只补 title,
   *   不会误删 content;反之亦然。整章重嵌(传入 content + title)时两边都会被刷新。
   */
  static async writeChunksForChapter(
    chapterId: string,
    bookId: string,
    chunks: ChapterVector[],
    source?: ChapterInputSnapshot,
  ): Promise<'written' | 'stale-input'> {
    if (!chapterId) return 'written';
    if (chunks.length === 0 && !source) return 'written';
    const snapshot = source ?? (await loadChapterInput(bookId, chapterId));

    const kindsToReplace = new Set<ChapterEmbeddingKind>(chunks.map((c) => c.kind));

    try {
      const db = await getDB();
      const tx = db.transaction(CHAPTER_CACHE_STORES, 'readwrite');
      const store = tx.objectStore('chapter-embeddings');
      if (snapshot && !(await inputStillCurrent(tx, bookId, chapterId, snapshot))) {
        await tx.done;
        return 'stale-input';
      }
      const index = store.index('by-chapterId');

      // 先清除本次要写入的 kind 对应的旧记录
      let cursor = await index.openCursor(chapterId);
      while (cursor) {
        const record = cursor.value as ChapterEmbedding;
        if (source || kindsToReplace.has(record.kind)) {
          await cursor.delete();
        }
        cursor = await cursor.continue();
      }

      // 写入新 chunk
      const now = Date.now();
      for (const chunk of chunks) {
        const record: ChapterEmbedding = {
          chapterId,
          bookId,
          kind: chunk.kind,
          chunkIndex: chunk.chunkIndex,
          vector: chunk.vector,
          ...(chunk.overview ? { overview: chunk.overview } : {}),
          textSnippet: chunk.textSnippet,
          model: CHAPTER_MODEL_VERSION,
          updatedAt: now,
          ...(snapshot
            ? {
                targetLanguage: snapshot.targetLanguage,
                inputSignature: snapshot.inputSignature,
                semanticSignature: snapshot.semanticSignature,
              }
            : {}),
        };
        await store.put(record, chunkKey(chapterId, chunk.kind, chunk.chunkIndex));
      }

      await tx.done;
      invalidateQuerySnapshot(db, bookId);
      return 'written';
    } catch (error) {
      console.error(`[ChapterEmbeddingService] writeChunksForChapter(${chapterId}) 失败:`, error);
      throw error;
    }
  }

  /**
   * 批量对账同一本书内指定章节的向量缓存与当前正文/标题状态（单事务分批读取，消除 N+1）。
   * - 章节不存在或段落/标题均为空 → 清残留，返回 'empty'
   * - 已有 chunk 完全新鲜 → 不开写事务，返回 'fresh'
   * - 原文/模型/布局未变但译文或目标语言变更 → 原地刷新元数据保留向量，返回 'refreshed'
   * - 缺失或语义/版本过期 → deleteStale 时清除过时 chunk，返回 'needs-embed'
   */
  static async reconcileChaptersForBook(
    bookId: string,
    chapterIds: string[],
    options: { deleteStale?: boolean } = {},
  ): Promise<Map<string, ChapterCacheReconcileResult>> {
    const results = new Map<string, ChapterCacheReconcileResult>();
    const ids = [...new Set(chapterIds.filter(Boolean))];
    if (!bookId || ids.length === 0) return results;
    const deleteStale = options.deleteStale !== false;

    const db = await getDB();
    const loaded = await loadBookChapterStatesAndRows(db, bookId, ids);
    const { toRefresh, toDelete } = await classifyReconcilePlan(loaded, deleteStale, results);
    if (toRefresh.length === 0 && toDelete.length === 0) {
      return results;
    }

    const fallbackIds = await applyReconcileWrites(db, bookId, toRefresh, toDelete, results);
    for (const id of fallbackIds) {
      results.set(id, await this.reconcileChapterCache(id, { deleteStale }));
    }
    return results;
  }

  /**
   * 对账单章向量缓存与当前数据库正文/标题状态：
   * - 章节不存在或段落为空 → 清残留，返回 'empty'
   * - 已有 chunk 完全新鲜 → 不改动，返回 'fresh'
   * - 原文/模型/布局未变但译文或目标语言变更 → 原地刷新元数据保留向量，返回 'refreshed'
   * - 缺失或语义/版本过期 → deleteStale=true 时清除过时 chunk，返回 'needs-embed'
   */
  static async reconcileChapterCache(
    chapterId: string,
    options: { deleteStale?: boolean } = {},
  ): Promise<ChapterCacheReconcileResult> {
    if (!chapterId) return 'empty';
    const deleteStale = options.deleteStale !== false;
    const lookup = await lookupChapterBookFromDB(chapterId);
    if (!lookup) {
      if (deleteStale) await this.deleteChunksForChapter(chapterId);
      return 'empty';
    }
    const map = await this.reconcileChaptersForBook(lookup.bookId, [chapterId], { deleteStale });
    return map.get(chapterId) ?? 'needs-embed';
  }

  /**
   * 计算并持久化单章的所有 chunk embedding。
   * - 默认（force=false）：先做只读/原地刷新对账，已新鲜、已刷新或空章直接跳过推理
   * - 显式强制重建（force=true）：跳过新鲜度检查，重跑推理并原子覆盖
   * - 推理前不删除旧缓存，确保中途失败或暂停时保留上一版完整缓存
   * - EmbeddingService 未就绪:抛错,由调用方(EmbeddingQueue)决定重试
   */
  static async embedChapter(
    chapterId: string,
    shouldContinue: () => Promise<boolean> = () => Promise.resolve(true),
    options: { force?: boolean } = {},
  ): Promise<boolean> {
    if (!chapterId) return true;

    // 定位 book 与 chapter title(直接扫 IndexedDB books,
    // 避免 import stores/books 形成循环依赖)
    const lookup = await lookupChapterBookFromDB(chapterId);
    if (!lookup) {
      // 章节已不存在(可能已被删除),顺便清一下残留
      await this.deleteChunksForChapter(chapterId);
      return true;
    }
    const { bookId } = lookup;
    if (!options.force) {
      const reconciledMap = await this.reconcileChaptersForBook(bookId, [chapterId], {
        deleteStale: false,
      });
      if (reconciledMap.get(chapterId) !== 'needs-embed') {
        return true;
      }
    }
    const snapshot = await loadChapterInput(bookId, chapterId);
    if (!snapshot) return true;
    if (snapshot.batchInputs.length === 0) {
      await this.writeChunksForChapter(chapterId, bookId, [], snapshot);
      return true;
    }

    if (!EmbeddingService.isReady()) {
      throw new Error('EmbeddingService 未就绪');
    }

    const previous = options.force ? [] : await this.getChunksForChapter(chapterId);
    const plan = planChapterVectors(snapshot, previous);
    const inputsToEmbed = plan.inputs;
    const vectors: Array<Float32Array | null> = [];
    for (let offset = 0; offset < inputsToEmbed.length; offset += CHAPTER_EMBED_BATCH_SIZE) {
      if (!(await shouldContinue())) return false;
      const inputs = inputsToEmbed.slice(offset, offset + CHAPTER_EMBED_BATCH_SIZE);
      const batchVectors = await EmbeddingService.embedBatch(inputs, 'document');
      if (batchVectors.length !== inputs.length || batchVectors.some((vector) => !vector)) {
        throw new Error(`章节 ${chapterId} 的批次嵌入失败，已保留上一版缓存`);
      }
      vectors.push(...batchVectors);
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
    if (!(await shouldContinue())) return false;

    const chunks = plan.build(vectors);
    if (chunks.length === 0) {
      // 全部失败,不改动已有 chunk(避免误删)
      throw new Error(`章节 ${chapterId} 的所有 chunk 嵌入失败`);
    }

    await this.writeChunksForChapter(chapterId, bookId, chunks, snapshot);
    return true;
  }

  /**
   * 混合检索整本书的章节。
   *
   * 流程(对应 design.md D3-D6):
   * 1. query 做 embed,与全书 chunk(content + title)算 raw cosine
   * 2. 按 chapterId 聚合 raw cosine:semantic_raw = max(title, summary, content_max/top3 blend)
   * 3. 模糊查询先用候选原文段落重排，再在章节粒度融合 RRF 并校准语义绝对置信度
   * 4. 关键词通道:title_kw 扫 [章节标题 + 卷标题],content_kw 扫各 content chunk snippet
   *    keyword = min(1, title_kw + max(summary_kw, content_kw))
   * 5. total = 0.85 × semantic + 0.15 × keyword；可选本地精排，再过滤弱匹配并取 top limit
   *
   * EmbeddingService 未就绪时抛错,由调用方(工具 handler)处理结构化错误。
   */
  static async queryChapters(
    bookId: string,
    query: string,
    limit = 5,
    targetLanguage?: AppLocale,
    options: ChapterQueryOptions = {},
  ): Promise<ChapterQueryMatch[]> {
    if (!bookId) throw new LocalizedError('BOOK_ID_REQUIRED', 'embeddingUi.bookRequired');
    if (!query || !query.trim())
      throw new LocalizedError('EMBEDDING_QUERY_REQUIRED', 'embeddingUi.queryRequired');
    if (!EmbeddingService.isReady()) {
      throw new LocalizedError('EMBEDDING_NOT_READY', 'embeddingUi.serviceNotReady');
    }

    const initialBook = await loadBookMetaFromDB(bookId);
    const language = targetLanguage ?? initialBook?.targetLanguage ?? 'zh-CN';
    const queryVec = await EmbeddingService.embed(query, 'query');
    if (!queryVec)
      throw new LocalizedError('QUERY_EMBEDDING_FAILED', 'embeddingUi.calculationFailed');

    const snapshot = await loadQuerySnapshot(bookId, language);
    const diagnostics = createChapterDiagnostics();
    const { chunks, hasUnavailableInput } = snapshot;
    if (chunks.length === 0) {
      if (!hasUnavailableInput) {
        options.report?.(diagnostics);
        return [];
      }
      throw new LocalizedError('CHAPTER_CACHE_REBUILDING', 'aiBookFeedback.cacheRebuilding');
    }

    const { candidates, originalTitles, queryIdentifiers } = collectChapterCandidates(
      snapshot,
      language,
      query,
      queryVec,
    );

    // ===== Pass 4:章节级 RRF + 置信度融合 =====
    const { scores: refined, queriedParagraphs } = await rerankChapterParagraphs(
      candidates.map((candidate) => ({
        chapterId: candidate.agg.chapterId,
        semanticRaw: candidate.semanticRaw,
        titleSemantic: Math.max(candidate.agg.titleSemantic, candidate.agg.summarySemantic),
        sourceTexts: [...candidate.agg.contentSnippets]
          .sort((a, b) => b.score - a.score)
          .slice(0, 2)
          .map((chunk) => chunk.sourceText),
      })),
      queryVec,
      CHAPTER_SEMANTIC_CALIBRATION,
    );
    const pool = rankChapters(query, { candidates, originalTitles, queryIdentifiers }, refined);
    const { needsRecheck, fusion } = await applyChapterIntentsAndRerank(
      query,
      pool,
      queryIdentifiers.length > 0,
      options,
      snapshot,
      language,
      diagnostics,
    );
    // 即使段落推理失败，也不能把等待期间已经失效的旧语言或旧内容作为回退结果返回。
    if (queriedParagraphs || needsRecheck) {
      const current = await loadQuerySnapshot(bookId, language);
      if (snapshotChanged(snapshot, current)) {
        throw new LocalizedError('CHAPTER_CACHE_REBUILDING', 'aiBookFeedback.cacheRebuilding');
      }
    }

    const eligible = diagnostics.fallbackReason === 'low_relevance' ? [] : pool;
    const { weight, rows } = chapterPage(eligible, fusion, limit, CHAPTER_FUSION_CAP);
    diagnostics.fusionWeight = weight;
    const directions = fusion?.directions;
    diagnostics.ranks = rows.map(({ candidate, initialRank, rerankRank }) => ({
      initialRank,
      rerankRank,
      ...(directions && { direction: directions.get(candidate) ?? null }),
    }));
    options.report?.(diagnostics);
    options.evaluateFusion?.((cap) =>
      chapterPage(eligible, fusion, limit, cap).rows.map((row) => row.candidate.agg.chapterId),
    );
    return rows.map(({ score, candidate }) => ({
      chapter_id: candidate.agg.chapterId,
      title: candidate.title,
      score,
      preview: pickChapterPreview(candidate.agg),
    }));
  }

  /**
   * 单事务批量检查整本书的章节向量状态（单一事实源，供 backlog 扫描、强制重建与任务中心统计共用）。
   * - 按 50 章分批读取 `chapter-contents`，避免 N+1 事务并控制瞬时内存
   * - 自动忽略已删除章节的孤儿 chunk
   * - 区分空章、新鲜章、可原地刷新元数据章、过期需重算章与缺失章
   */
  static async inspectBookChapters(bookId: string): Promise<BookChapterInspection> {
    const emptyResult: BookChapterInspection = {
      embeddableChapterIds: [],
      emptyChapterIds: [],
      freshChapterIds: [],
      refreshableChapterIds: [],
      staleChapterIds: [],
      missingChapterIds: [],
    };
    if (!bookId) return emptyResult;

    const db = await getDB();
    const tx = db.transaction(CHAPTER_CACHE_STORES, 'readonly');
    const [book, allChunks] = await Promise.all([
      tx.objectStore('books').get(bookId),
      tx.objectStore('chapter-embeddings').index('by-bookId').getAll(bookId),
    ]);
    if (!book?.volumes) {
      await tx.done;
      return emptyResult;
    }

    const chapters: Chapter[] = [];
    for (const v of book.volumes) {
      for (const ch of v.chapters ?? []) {
        chapters.push(ch);
      }
    }
    if (chapters.length === 0) {
      await tx.done;
      return emptyResult;
    }

    const byChapter = new Map<string, ChapterEmbedding[]>();
    for (const chunk of allChunks as ChapterEmbedding[]) {
      const list = byChapter.get(chunk.chapterId) ?? [];
      list.push(chunk);
      byChapter.set(chunk.chapterId, list);
    }

    const states: Array<{ id: string; state: ChapterInputState }> = [];
    const BATCH = 50;
    const contentStore = tx.objectStore('chapter-contents');
    for (let offset = 0; offset < chapters.length; offset += BATCH) {
      const slice = chapters.slice(offset, offset + BATCH);
      const records = await Promise.all(slice.map((ch) => contentStore.get(ch.id)));
      for (let i = 0; i < slice.length; i++) {
        const ch = slice[i]!;
        const state = chapterInputState(book, ch.id, records[i], undefined, ch);
        if (state) states.push({ id: ch.id, state });
      }
    }
    await tx.done;

    const result: BookChapterInspection = {
      embeddableChapterIds: [],
      emptyChapterIds: [],
      freshChapterIds: [],
      refreshableChapterIds: [],
      staleChapterIds: [],
      missingChapterIds: [],
    };

    for (let offset = 0; offset < states.length; offset += BATCH) {
      const slice = states.slice(offset, offset + BATCH);
      const evaluated = await Promise.all(
        slice.map(async ({ id, state }) => {
          if (state.batchInputs.length === 0) {
            return { id, status: 'empty' as ChapterChunkEvaluation };
          }
          const rows = byChapter.get(id) ?? [];
          if (rows.length === 0) {
            return { id, status: 'missing' as ChapterChunkEvaluation };
          }
          const snapshot = await computeSnapshot(state);
          return { id, status: evaluateChapterChunks(rows, snapshot) };
        }),
      );
      for (const { id, status } of evaluated) {
        if (status === 'empty') {
          result.emptyChapterIds.push(id);
          continue;
        }
        result.embeddableChapterIds.push(id);
        if (status === 'fresh') result.freshChapterIds.push(id);
        else if (status === 'refreshable') result.refreshableChapterIds.push(id);
        else if (status === 'stale') result.staleChapterIds.push(id);
        else result.missingChapterIds.push(id);
      }
    }

    return result;
  }

  /** 返回一本书所有非空可嵌入章节 ID（按卷章顺序），供强制重建跳过空章节。 */
  static async getEmbeddableChapterIds(bookId: string): Promise<string[]> {
    const inspection = await this.inspectBookChapters(bookId);
    return inspection.embeddableChapterIds;
  }

  /**
   * 供任务中心 UI 使用的只读章节嵌入统计（与 backlog 扫描共享单一事实源）。
   * - `total`: 可嵌入（非空）章节数
   * - `embedded`: 完全新鲜的章节数
   * - `stale`: 已有旧版/不匹配缓存的章节数（不含孤儿 chunk）
   */
  static async getBookEmbeddingStats(bookId: string): Promise<BookChapterEmbeddingStats> {
    if (!bookId) return { embedded: 0, total: 0, stale: 0 };
    const inspection = await this.inspectBookChapters(bookId);
    return {
      embedded: inspection.freshChapterIds.length,
      total: inspection.embeddableChapterIds.length,
      stale: inspection.staleChapterIds.length + inspection.refreshableChapterIds.length,
    };
  }

  /**
   * 扫描整本书,返回真正需要模型推理（重新嵌入）的章节 ID 列表。
   * - 空章节不入队，避免无限重试
   * - 原文/模型/结构未变、仅译文或目标语言变更的章节（refreshable）在此原地刷新元数据，不入队重算
   */
  static async findChaptersNeedingEmbedding(bookId: string): Promise<string[]> {
    if (!bookId) return [];
    const inspection = await this.inspectBookChapters(bookId);
    const needsSet = new Set<string>([
      ...inspection.missingChapterIds,
      ...inspection.staleChapterIds,
    ]);

    if (inspection.refreshableChapterIds.length > 0) {
      const reconciled = await this.reconcileChaptersForBook(
        bookId,
        inspection.refreshableChapterIds,
        { deleteStale: false },
      );
      for (const [chId, status] of reconciled) {
        if (status === 'needs-embed') {
          needsSet.add(chId);
        }
      }
    }

    return inspection.embeddableChapterIds.filter((id) => needsSet.has(id));
  }
}
