/**
 * 记忆打分：按证据取最强的一项，而不是把几个信号加权相加。
 *
 * 一条记忆只要有一种足够强的证据就该带出：
 * - 语义：正在翻译的原文（切成小段）与记忆分段之间的最大余弦相似度，按当前嵌入模型
 *   实测的分布校准成 [0, 1] 的置信度（见 SEMANTIC_CALIBRATION）。
 * - 原文写法：记忆里单独写出的原文写法出现在原文里（见 memory-evidence）。
 *   翻译约定类记忆与剧情原文的语义相似度很低，只能靠它触发。
 *   记忆里原样写着本章的标题时同样算（章节梗概类的记忆）。
 * - 条目：记忆提到本块出现的术语或角色。有语义向量时只作为加成，没有时可以单独带出。
 * - 搜索关键词：search_memories 的自然语言查询与记忆文本的字面重合。
 *
 * 相关度 total = max(语义置信度, 字面证据置信度)，默认阈值 0.30。
 * 时间衰减只用于相关度相同时的排序，不计入相关度。
 *
 * 校准常数与取舍由 scripts/embedding-eval 用真实模型在评测集上测得。
 */
import type { Memory } from 'src/models/memory';
import type { ScoreBreakdown } from 'src/models/novel';
import { cosineSimilarity as calculateSemanticSim } from 'src/utils/cosine-similarity';
import {
  calculateEntityEvidence,
  calculateQueryOverlap,
  findChapterTitleMention,
  findSourcePhraseMatch,
  type RecallEntity,
} from 'src/services/memory-evidence';
export { calculateSemanticSim };

export const DEFAULT_CHAR_BUDGET = 2000;
export const HARD_ITEM_CAP = 25;
export const DEFAULT_MIN_SCORE = 0.3;
/** 一次最多带出多少条记忆 */
const DEFAULT_TOP_K = 8;
/**
 * 只靠原文写法带出（语义没有达标）的记忆最多占这么多条：一块原文里的写法能触发很多条约定时，
 * 留出名额给语义命中的剧情记忆。写法更长（更确定）的优先。
 */
export const PHRASE_ONLY_CAP = 4;

/**
 * 语义相似度到置信度的校准，针对当前嵌入模型（bekko-embedding-v1-a25m）实测：
 * 按 160–400 字切开的日文原文对中文记忆，相关记忆的最大余弦中位数约 0.47，
 * 无关记忆的 90 分位约 0.36、99 分位约 0.44。更换模型后要重新测。
 *
 * - admit：余弦达到它时置信度正好是默认阈值 DEFAULT_MIN_SCORE。
 * - full：余弦达到它时置信度为 1。
 * - backgroundMargin：记忆够多时，准入线不低于「本批相似度的中位数 + 这个差值」。
 *   整批都偏高（原文与记忆的题材、语言都很接近）时，绝对值会失去区分度。
 * - minBackground：少于这么多条有向量的记忆时估不出背景水平，只用绝对准入线。
 */
export const SEMANTIC_CALIBRATION = {
  admit: 0.42,
  full: 0.62,
  backgroundMargin: 0.14,
  minBackground: 8,
} as const;
/** 低于准入线这么多时置信度降到 0 */
const SEMANTIC_FADE_RANGE = 0.12;
/** 记忆提到本块条目时，折算成余弦相似度的加成上限 */
const ENTITY_SIMILARITY_BONUS = 0.03;
/** 没有语义向量时，条目证据（calculateEntityEvidence）达到这个值即到默认阈值 */
const ENTITY_EVIDENCE_AT_THRESHOLD = 0.6;
/** 原文写法的置信度：两个字 0.7，每多一个字加 0.1，五个字及以上为 1 */
const PHRASE_BASE_CONFIDENCE = 0.5;
/** 记忆里原样写着本章标题时的置信度 */
const TITLE_MENTION_CONFIDENCE = 0.8;
const PHRASE_CONFIDENCE_PER_CHAR = 0.1;

/** RRF 平滑常数（章节检索使用）。候选通常不超过 500，取 10 能保留足够的头部区分度。 */
const RANK_FUSION_K = 10;

/**
 * 章节检索用的 dense 置信度校准区间：低于 floor 的原始余弦视为无语义证据，
 * 达到 full 时绝对置信度饱和，候选池足够大时仍需批内对比度。
 */
const SEMANTIC_CONFIDENCE_FLOOR = 0.3;
export const SEMANTIC_CONFIDENCE_FULL = 0.65;
/** 中等绝对相似度需要至少比本批中位数高出该幅度，才获得完整对比度置信度。 */
const SEMANTIC_CONTRAST_FULL_DELTA = 0.08;
const SEMANTIC_CONTRAST_MIN_BATCH = 4;

const RECENCY_HALF_LIFE_DAYS = 30;
const MS_PER_DAY = 24 * 60 * 60 * 1000;

export interface ScoredMemory {
  memory: Memory;
  breakdown: ScoreBreakdown;
}

export interface ScoringContext {
  /** 本块出现的术语与角色（原名加译名、别名）。搜索记忆时传空数组。 */
  chunkEntities: RecallEntity[];
  /**
   * 搜索记忆时是自然语言查询；翻译时是章节标题。
   * 没有 chunkText 时按搜索处理：查询与记忆文本的字面重合计入字面证据。
   */
  rawQuery?: string | undefined;
  /** 正在翻译的原文。传入时按翻译注入处理：比对记忆里的原文写法，标题不做模糊匹配。 */
  chunkText?: string | undefined;
  chunkEmbedding?: Float32Array | number[] | undefined;
  /** 原文切成小段后的多个查询向量，存在时优先于 chunkEmbedding */
  chunkEmbeddings?: ReadonlyArray<Float32Array | number[]> | undefined;
  now: number;
  /**
   * 期望的 embedding 模型版本。传入时,`memory.embeddingModel` 与之不匹配的记录
   * 会被视为无语义向量,避免跨 embedding 空间的余弦相似度退化成噪声。
   */
  expectedModelVersion?: string | undefined;
}

/**
 * 从自然语言 query 里抽出"语义单元"——用于搜索场景的部分匹配打分。
 *
 * 单元 = CJK 连续块(汉字/假名)∪ 字母数字词 ∪ identifier 字符。忽略标点和空白分隔符。
 * - CJK / ALPHA_RUN:长度 ≥ 2 才入,避免单字噪声(单个汉字在大量 memory 里都能命中)
 * - IDENTIFIER_RUN:**单字符即入**,因为圈号/罗马数字本身就是完整的章节序号 token
 *   (轻小说章节标题大量用 ① ⑥ Ⅴ 这类),长度过滤会把它们误删
 */
const CJK_RUN =
  /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}々ー〇][\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{M}々ー〇]*/gu;
const ALPHA_RUN = /[\p{L}\p{N}][\p{L}\p{N}\p{M}]*/gu;
/**
 * Identifier 字符:
 * - U+2460–U+24FF: 圈号(① ② ⑥ ⑳ ㈠ ㊀ etc.)
 * - U+2160–U+217F: 罗马数字(Ⅰ Ⅱ Ⅲ ⅷ ⅹ etc.)
 * 单字符即一个 unit;不与相邻 CJK / ALPHA 合并(它们各自有独立扫描)。
 */
const IDENTIFIER_RUN = /[\u2460-\u24ff\u2160-\u217f]/g;

/** 仅归一化全角 ASCII，保留圈号/罗马数字等独立 identifier 的字符身份。 */
function normalizeFullWidthAscii(value: string): string {
  return value.replace(/[\uff01-\uff5e]/g, (character) =>
    String.fromCharCode(character.charCodeAt(0) - 0xfee0),
  );
}

export function extractQueryUnits(query: string): string[] {
  const units: string[] = [];
  const lower = normalizeFullWidthAscii(query).toLowerCase();
  for (const m of lower.matchAll(CJK_RUN)) {
    if ([...m[0]].length >= 2) units.push(m[0]);
  }
  // CJK 与章节序号各自成组，其他脚本保留组合符；孤立组合符不是词。
  const otherScripts = lower.replace(CJK_RUN, ' ').replace(IDENTIFIER_RUN, ' ');
  for (const m of otherScripts.matchAll(ALPHA_RUN)) {
    if ([...m[0]].filter((character) => /[\p{L}\p{N}]/u.test(character)).length >= 2)
      units.push(m[0]);
  }
  for (const m of lower.matchAll(IDENTIFIER_RUN)) {
    units.push(m[0]);
  }
  return units;
}

/**
 * 判断 unit 是不是 "identifier" — 章节序号/卷号性质的强结构信号。
 *
 * 包含:
 * - 纯阿拉伯数字(`83`、`100`)
 * - 纯中文数字(`〇一二三四五六七八九十百千` 组合,如 `八十三`)
 * - 圈号(① ⑥ etc.,U+2460–U+24FF)
 * - 罗马数字(Ⅰ Ⅴ Ⅹ,U+2160–U+217F)
 *
 * 这类 unit 在打分和惩罚时都享有比专名更强的权重 — query 里出现 identifier 通常
 * 表示用户想精确命中某个具体章节(83 / 第六章 / ⑥),系统应据此严格匹配。
 */
const ARABIC_NUMBER = /^\d+$/;
const CHINESE_NUMBER = /^[〇一二三四五六七八九十百千]+$/;
const CIRCLED_OR_ROMAN = /^[\u2460-\u24ff\u2160-\u217f]$/;
export function isIdentifierUnit(unit: string): boolean {
  return ARABIC_NUMBER.test(unit) || CIRCLED_OR_ROMAN.test(unit) || CHINESE_NUMBER.test(unit);
}

/**
 * 复合 query 切分:按 CJK/西文标点和空白断句,过滤掉太短的片段。
 * 单问题返回 [原 query];多子问题返回 [原 query, 子 1, 子 2, ...]
 * —— 保留原 query 作为基线,让恰好能精确匹配整句的 memory 不被拆分稀释。
 *
 * 例:"老瓦的称号是什么，他和芬恩是什么关系" →
 *   ["老瓦的称号是什么，他和芬恩是什么关系",
 *    "老瓦的称号是什么",
 *    "他和芬恩是什么关系"]
 */
const COMPOUND_SPLIT_RE = /[，,、；;。？?！!\s]+/;
function splitCompoundQuery(query: string): string[] {
  const trimmed = query.trim();
  if (!trimmed) return [];
  const parts = trimmed.split(COMPOUND_SPLIT_RE).filter((p) => p.length >= 2);
  if (parts.length <= 1) return [trimmed];
  return [trimmed, ...parts];
}

/**
 * summary 是"检索标题",命中权重 1.0;content-only 命中按 0.5 折算。
 * 目的:同样部分匹配的两条 memory,summary 含字面的排在前面
 * (之前 summary 与 content 合成 haystack,summary 命中被 content 长度稀释)。
 */
const SUMMARY_HIT_WEIGHT = 1.0;
const CONTENT_HIT_WEIGHT = 0.5;

/**
 * 可选的关键词打分上下文,由调用方(章节检索)注入,让专名 / identifier / 稀有词
 * 命中获得额外加权。
 *
 * 加权优先级(按 unit 选**第一项匹配**,不复合):
 * 1. **identifierBoost**: 当 unit 是 identifier(圈号/罗马数字/纯数字/纯中文数字)时,
 *    命中分乘以此系数。Identifier 是最强的精确定位信号(结构性),应永远独占。
 * 2. **idfWeights**: 数据驱动的稀有度加权。Map<unit, idf ∈ [0, 1]>。
 *    multiplier = 0.3 + 1.7 × idf,即稀有 unit 拿 2.0×、最常见 unit 仅 0.3× 抑制。
 *    (round 5 收紧:常见词从 0.5× 进一步压到 0.3×,让锚点稀有词对排序的影响更激进)。
 *    比固定 properNoun boost 鲁棒 — 角色名在很多章出现时不会被误抬。
 * 3. **properNouns + boost**(fallback): 没传 idfWeights 时回落到固定 boost,
 *    保持 round 2 的向后兼容(memory 注入路径仍走这条)。
 * 加权后 clamp 到 [0, 1]。
 *
 * 不传 / 传空 → 行为与旧逻辑完全一致(memory-scoring 自身不维护这些表)。
 */
export interface KeywordScoringOptions {
  properNouns?: Set<string>;
  boost?: number;
  identifierBoost?: number;
  idfWeights?: Map<string, number>;
}

/**
 * 同一 unit 对 summary / content 的基础命中分(取 max)。
 * summary 命中完整权重,content-only 折半。
 */
function computeBaseUnitScore(unit: string, summary: string, content: string): number {
  if (isIdentifierUnit(unit)) {
    const summaryHit = containsExactIdentifier(summary, unit) ? SUMMARY_HIT_WEIGHT : 0;
    const contentHit = containsExactIdentifier(content, unit) ? CONTENT_HIT_WEIGHT : 0;
    return Math.max(summaryHit, contentHit);
  }
  const sRatio = summary ? partialMatchLength(unit, summary) / unit.length : 0;
  const cRatio = content ? partialMatchLength(unit, content) / unit.length : 0;
  return Math.max(sRatio * SUMMARY_HIT_WEIGHT, cRatio * CONTENT_HIT_WEIGHT);
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** identifier 不做最长公共子串；数字序列还要求左右不与同类数字相连。 */
function containsExactIdentifier(haystack: string, unit: string): boolean {
  if (!haystack) return false;
  const escaped = escapeRegExp(unit);
  if (ARABIC_NUMBER.test(unit)) {
    return new RegExp(`(^|[^0-9])${escaped}(?![0-9])`).test(haystack);
  }
  if (CHINESE_NUMBER.test(unit)) {
    return new RegExp(
      `(^|[^〇一二三四五六七八九十百千])${escaped}(?![〇一二三四五六七八九十百千])`,
    ).test(haystack);
  }
  return haystack.includes(unit);
}

/**
 * identifier 加权档:unit 是章节/卷号类结构字符时的强信号,最优先匹配。
 */
function identifierMultiplier(unit: string, options: KeywordScoringOptions | undefined): number {
  const identifierBoost = options?.identifierBoost ?? 1;
  if (identifierBoost <= 1) return 1;
  return isIdentifierUnit(unit) ? identifierBoost : 1;
}

/**
 * idf 数据驱动档:稀有 unit 拿 2.0×,最常见 unit 压到 0.3×。
 * round 5 收紧:常见词从 0.5× 压到 0.3×,稀有上限不变。
 */
function idfMultiplier(unit: string, options: KeywordScoringOptions | undefined): number {
  const idfWeights = options?.idfWeights;
  if (!idfWeights) return 1;
  const w = idfWeights.get(unit);
  if (w === undefined) return 1;
  return 0.3 + 1.7 * w;
}

/**
 * properNoun fallback 档:固定 boost,仅当 unit 在配置的 properNouns 集合里。
 */
function properNounMultiplier(unit: string, options: KeywordScoringOptions | undefined): number {
  const boost = options?.boost ?? 1;
  if (boost <= 1) return 1;
  return options?.properNouns?.has(unit) ? boost : 1;
}

/**
 * 加权优先级:identifier(结构性)→ idf(数据驱动)→ properNoun(配置 fallback)
 * 三者**互斥**(不复合):一旦匹配上一档就不再看下一档,避免角色名同时拿 boost+idf
 * 这种"先验+后验"复合放大。
 */
function selectUnitMultiplier(unit: string, options: KeywordScoringOptions | undefined): number {
  const m1 = identifierMultiplier(unit, options);
  if (m1 !== 1) return m1;
  const m2 = idfMultiplier(unit, options);
  if (m2 !== 1) return m2;
  return properNounMultiplier(unit, options);
}

/**
 * 单条(不含子拆分)query 对 memory 的关键词部分匹配分。
 * summary / content 分别打分,取 max,再按单元平均。
 */
function scoreSingleQueryAgainstMemory(
  query: string,
  memory: Memory,
  options?: KeywordScoringOptions,
): number {
  const units = extractQueryUnits(query);
  if (units.length === 0) return 0;
  const summary = normalizeFullWidthAscii(memory.summary ?? '').toLowerCase();
  const content = normalizeFullWidthAscii(memory.content ?? '').toLowerCase();
  if (!summary && !content) return 0;

  let totalScore = 0;
  for (const unit of units) {
    let unitScore = computeBaseUnitScore(unit, summary, content);
    if (unitScore > 0) {
      const multiplier = selectUnitMultiplier(unit, options);
      if (multiplier !== 1) {
        // multiplier > 1 时 clamp [0, 1];multiplier < 1 时不 clamp(允许 0.5x 抑制泛词)。
        unitScore = Math.min(1, unitScore * multiplier);
      }
    }
    totalScore += unitScore;
  }
  return totalScore / units.length;
}

/**
 * 部分匹配打分:对每个语义单元,找它在 memory 里的最长公共子串,
 * 把长度 / 单元长度作为该单元的命中分(0~1)。两层改进:
 *
 * 1. **summary / content 分别打分**:summary 命中权重 1.0,content-only 权重 0.5。
 *    这样 summary 含关键字面的 memory 排序更靠前,不再被 content 长度稀释。
 * 2. **复合 query 拆分取 max**:按标点切子 query,分别打分取最大值。
 *    "老瓦的称号，他和芬恩的关系"只覆盖其中一问的 memory 也能拿到高分,
 *    不被不相关的子问题拖累。
 *
 * 例:query "闇のマリアンヌ" 对 memory(summary="闇の[角色名]") →
 *   sRatio = 2/7 ≈ 0.286,content=0 → unitScore = 0.286。
 */
export function calculateQueryKeywordScore(
  query: string,
  memory: Memory,
  options?: KeywordScoringOptions,
): number {
  const subQueries = splitCompoundQuery(query);
  let maxScore = 0;
  for (const sub of subQueries) {
    const score = scoreSingleQueryAgainstMemory(sub, memory, options);
    if (score > maxScore) maxScore = score;
  }
  return maxScore;
}

/**
 * 返回 unit 在 haystack 中的最长公共子串长度。从大到小试,首次命中即返回
 * (早停,避免 O(n²) 完整扫)。
 *
 * 长度处理:
 * - length === 1:由 extractQueryUnits 的契约保证只有 identifier 字符(圈号 / 罗马数字)
 *   才会以单字符进来,所以直接 includes 检查即可 — 它们都是低噪声字符,不会像
 *   单字汉字那样到处误命中。
 * - length >= 2:正常的最长公共子串扫描。
 */
function partialMatchLength(unit: string, haystack: string): number {
  if (unit.length === 0) return 0;
  if (unit.length === 1) return haystack.includes(unit) ? 1 : 0;
  if (haystack.includes(unit)) return unit.length;
  for (let len = unit.length - 1; len >= 2; len--) {
    for (let i = 0; i + len <= unit.length; i++) {
      if (haystack.includes(unit.slice(i, i + len))) return len;
    }
  }
  return 0;
}

/**
 * 计算时间衰减因子:exp(-ageDays / 30)
 * lastAccessedAt 越新,返回值越接近 1。
 */
export function calculateRecencyFactor(memory: Memory, now: number): number {
  const ts = memory.lastAccessedAt ?? memory.createdAt ?? now;
  const ageMs = Math.max(0, now - ts);
  const ageDays = ageMs / MS_PER_DAY;
  return Math.exp(-ageDays / RECENCY_HALF_LIFE_DAYS);
}

type EmbeddingVector = number[] | Float32Array;

function resolveChunkEmbeddings(context: ScoringContext): EmbeddingVector[] {
  const chunkEmbeddings = context.chunkEmbeddings?.filter((embedding) => embedding.length > 0);
  if (chunkEmbeddings && chunkEmbeddings.length > 0) return [...chunkEmbeddings];
  if (context.chunkEmbedding && context.chunkEmbedding.length > 0) {
    return [context.chunkEmbedding];
  }
  return [];
}

function resolveMemoryEmbeddings(memory: Memory): EmbeddingVector[] {
  return memory.embeddings?.filter((embedding) => embedding.length > 0) ?? [];
}

/**
 * 查询分段与记忆分段两两之间最高的余弦相似度。
 *
 * 原文切成小段后，只要有一段与记忆的摘要或某段正文对得上就算相关：
 * 取平均或做覆盖率加权会让相关的那一小段被前后无关的剧情稀释。
 */
export function calculateMaxSimilarity(
  memoryEmbeddings: ReadonlyArray<EmbeddingVector>,
  chunkEmbeddings: ReadonlyArray<EmbeddingVector>,
): number {
  let best = 0;
  for (const memoryEmbedding of memoryEmbeddings) {
    for (const chunkEmbedding of chunkEmbeddings) {
      const similarity = calculateSemanticSim(memoryEmbedding, chunkEmbedding);
      if (similarity > best) best = similarity;
    }
  }
  return best;
}

function medianOf(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[middle]! : (sorted[middle - 1]! + sorted[middle]!) / 2;
}

/** 本批的语义准入线：绝对准入线与「背景中位数 + 差值」取较高者 */
function resolveSemanticAdmission(similarities: Array<number | null>): number {
  const valid = similarities.filter((value): value is number => value !== null);
  if (valid.length < SEMANTIC_CALIBRATION.minBackground) return SEMANTIC_CALIBRATION.admit;
  return Math.max(
    SEMANTIC_CALIBRATION.admit,
    medianOf(valid) + SEMANTIC_CALIBRATION.backgroundMargin,
  );
}

/** 余弦相似度校准成置信度：准入线处为 DEFAULT_MIN_SCORE，往上线性升到 1，往下很快降到 0 */
function calibrateSemanticConfidence(similarity: number, admission: number): number {
  if (similarity >= admission) {
    const span = SEMANTIC_CALIBRATION.full - SEMANTIC_CALIBRATION.admit;
    return (
      DEFAULT_MIN_SCORE + (1 - DEFAULT_MIN_SCORE) * Math.min(1, (similarity - admission) / span)
    );
  }
  return DEFAULT_MIN_SCORE * Math.max(0, 1 - (admission - similarity) / SEMANTIC_FADE_RANGE);
}

function phraseConfidence(length: number): number {
  return Math.min(1, PHRASE_BASE_CONFIDENCE + PHRASE_CONFIDENCE_PER_CHAR * length);
}

/**
 * 批量打分，返回与输入下标一一对应的结果（不排序）。
 *
 * 语义的准入线依赖整批的背景水平，条目证据依赖条目在整批记忆里的稀有度，
 * 所以只提供批量入口。
 */
export function scoreMemoriesBatch(memories: Memory[], context: ScoringContext): ScoredMemory[] {
  if (!memories || memories.length === 0) return [];

  const chunkEmbeddings = resolveChunkEmbeddings(context);
  const similarities: Array<number | null> = memories.map((memory) => {
    if (chunkEmbeddings.length === 0) return null;
    if (context.expectedModelVersion && memory.embeddingModel !== context.expectedModelVersion) {
      return null;
    }
    const memoryEmbeddings = resolveMemoryEmbeddings(memory);
    if (memoryEmbeddings.length === 0) return null;
    return calculateMaxSimilarity(memoryEmbeddings, chunkEmbeddings);
  });
  const admission = resolveSemanticAdmission(similarities);

  const entities = context.chunkEntities ?? [];
  const entityEvidence = calculateEntityEvidence(memories, entities);
  const entityNames = entities.map((entity) => entity.name).filter(Boolean);
  const translating = Boolean(context.chunkText);
  const query = context.rawQuery?.trim() ?? '';
  // 章节标题也是正在翻译的原文；搜索时查询本身就是要找的写法
  const sourceText = [query, context.chunkText ?? ''].filter(Boolean).join('\n');
  // 翻译时章节标题不做模糊的字面比对：只重合两三个字不是证据
  const queryOverlap = translating ? [] : calculateQueryOverlap(memories, query);

  return memories.map((memory, index) => {
    const similarity = similarities[index] ?? null;
    const entity = entityEvidence[index] ?? 0;
    const semantic =
      similarity === null
        ? 0
        : calibrateSemanticConfidence(
            similarity + ENTITY_SIMILARITY_BONUS * Math.min(1, entity),
            admission,
          );

    const phrase = findSourcePhraseMatch(memory, sourceText, entityNames, translating);
    const titleMention = translating ? findChapterTitleMention(memory, query) : null;
    const literal = [
      phrase ? phraseConfidence(phrase.length) : 0,
      titleMention ? TITLE_MENTION_CONFIDENCE : 0,
      queryOverlap[index] ?? 0,
      // 有语义向量的记忆不能只凭提到条目带出：剧情记忆顺带提到主角不该每块都带出
      similarity === null
        ? Math.min(1, (entity / ENTITY_EVIDENCE_AT_THRESHOLD) * DEFAULT_MIN_SCORE)
        : 0,
    ];
    const keyword = Math.min(1, Math.max(...literal));

    const breakdown: ScoreBreakdown = {
      version: 2,
      scoringMode: similarity === null ? 'fallback' : 'semantic',
      semantic,
      keyword,
      recency: calculateRecencyFactor(memory, context.now),
      semanticWeighted: semantic,
      keywordWeighted: keyword,
      recencyWeighted: 0,
      total: Math.max(semantic, keyword),
    };
    if (similarity !== null) breakdown.similarity = similarity;
    const matchedPhrase = phrase?.phrase ?? titleMention;
    if (matchedPhrase) breakdown.matchedPhrase = matchedPhrase;
    return { memory, breakdown };
  });
}

function clamp01(value: number): number {
  return Math.min(1, Math.max(0, value));
}

/**
 * 把 raw cosine 校准成 [0, 1] 置信度。
 *
 * 中等相似度必须同时明显高于本批中位数，避免“整批都无关，但相对第一名仍被 RRF
 * 抬成满分”。候选过少时无法可靠估计背景分布，只应用绝对相似度校准。
 * 主动检索可传入模型对应的绝对区间，默认保持自动记忆注入的保守区间。
 */
export function calculateSemanticConfidenceScores(
  values: Array<number | null>,
  calibration: { floor: number; full: number } = {
    floor: SEMANTIC_CONFIDENCE_FLOOR,
    full: SEMANTIC_CONFIDENCE_FULL,
  },
): number[] {
  const valid = values.filter((value): value is number => value !== null).sort((a, b) => a - b);
  const middle = Math.floor(valid.length / 2);
  const median =
    valid.length === 0
      ? 0
      : valid.length % 2 === 1
        ? valid[middle]!
        : (valid[middle - 1]! + valid[middle]!) / 2;

  return values.map((value) => {
    if (value === null) return 0;
    const absoluteConfidence = clamp01(
      (value - calibration.floor) / (calibration.full - calibration.floor),
    );
    if (absoluteConfidence === 0 || valid.length < SEMANTIC_CONTRAST_MIN_BATCH) {
      return absoluteConfidence;
    }
    const contrastConfidence = clamp01((value - median) / SEMANTIC_CONTRAST_FULL_DELTA);
    return absoluteConfidence * contrastConfidence;
  });
}

/**
 * 把一个信号列表转成 [0, 1] 的 RRF 排名分。相同原始分使用相同名次；null 不参赛。
 */
export function calculateNormalizedRrfScores(values: Array<number | null>): number[] {
  const ranked = values
    .map((value, index) => ({ value, index }))
    .filter((item): item is { value: number; index: number } => item.value !== null)
    .sort((a, b) => b.value - a.value || a.index - b.index);
  const scores = values.map(() => 0);
  let lastValue: number | undefined;
  let lastRank = 0;
  ranked.forEach((item, sortedIndex) => {
    if (lastValue === undefined || Math.abs(item.value - lastValue) > 1e-9) {
      lastRank = sortedIndex + 1;
      lastValue = item.value;
    }
    scores[item.index] = (RANK_FUSION_K + 1) / (RANK_FUSION_K + lastRank);
  });
  return scores;
}

/** 这条记忆是否只靠原文写法达标（语义没有达标） */
function isPhraseOnly(breakdown: ScoreBreakdown, minScore: number): boolean {
  return Boolean(breakdown.matchedPhrase) && breakdown.semantic < minScore;
}

/**
 * 选出相关的记忆，按相关度从高到低：
 * 1. 相关度不低于 minScore
 * 2. 相关度相同时，最近访问过的在前
 * 3. 最多 topK 条，其中只靠原文写法带出的最多 PHRASE_ONLY_CAP 条
 */
export function selectTopRelevant(
  scoredMemories: ScoredMemory[],
  minScore: number = DEFAULT_MIN_SCORE,
  topK: number = DEFAULT_TOP_K,
): ScoredMemory[] {
  if (!scoredMemories || scoredMemories.length === 0) return [];
  const ranked = scoredMemories
    .filter((item) => item.breakdown.total >= minScore)
    .sort(
      (a, b) =>
        b.breakdown.total - a.breakdown.total ||
        (b.memory.lastAccessedAt ?? 0) - (a.memory.lastAccessedAt ?? 0),
    );
  const selected: ScoredMemory[] = [];
  let phraseOnly = 0;
  for (const item of ranked) {
    if (selected.length >= Math.max(0, topK)) break;
    if (isPhraseOnly(item.breakdown, minScore)) {
      if (phraseOnly >= PHRASE_ONLY_CAP) continue;
      phraseOnly += 1;
    }
    selected.push(item);
  }
  return selected;
}

/**
 * 翻译注入用的选择：先按 selectTopRelevant 选出相关的记忆，再按字符预算贪心填充。
 * 返回被选中的 Memory（相关度从高到低）。
 */
export function selectByBudget(
  scoredMemories: ScoredMemory[],
  charBudget: number = DEFAULT_CHAR_BUDGET,
  hardCap: number = HARD_ITEM_CAP,
  minScore: number = DEFAULT_MIN_SCORE,
  topK: number = DEFAULT_TOP_K,
  getCost: (memory: Memory) => number = (memory) => (memory.summary ?? '').length,
): Memory[] {
  return selectMemoriesWithinBudget(
    selectTopRelevant(scoredMemories, minScore, topK).map((item) => item.memory),
    charBudget,
    hardCap,
    getCost,
  );
}

/** 按既有顺序填充预算；超长项跳过，避免阻挡后续可容纳的记忆。 */
export function selectMemoriesWithinBudget(
  memories: Memory[],
  charBudget: number,
  hardCap: number = HARD_ITEM_CAP,
  getCost: (memory: Memory) => number = (memory) => (memory.summary ?? '').length,
): Memory[] {
  const selected: Memory[] = [];
  let usedChars = 0;
  for (const memory of memories) {
    if (selected.length >= hardCap) break;
    const cost = getCost(memory);
    if (usedChars + cost > charBudget) continue;
    selected.push(memory);
    usedChars += cost;
  }

  return selected;
}
