import { describe, test, expect } from 'bun:test';
import type { Memory } from 'src/models/memory';
import type { ScoreBreakdown } from 'src/models/novel';
import {
  calculateMaxSimilarity,
  calculateRecencyFactor,
  calculateSemanticSim,
  calculateQueryKeywordScore,
  scoreMemoriesBatch,
  selectByBudget,
  selectTopRelevant,
  DEFAULT_MIN_SCORE,
  PHRASE_ONLY_CAP,
  SEMANTIC_CALIBRATION,
} from 'src/services/memory-scoring';
import type { ScoredMemory } from 'src/services/memory-scoring';

const MS_PER_DAY = 24 * 60 * 60 * 1000;
const MODEL = 'test-model';

function makeMemory(overrides: Partial<Memory> = {}): Memory {
  const mem: Memory = {
    id: overrides.id ?? 'm1',
    bookId: overrides.bookId ?? 'b1',
    content: overrides.content ?? '',
    summary: overrides.summary ?? '',
    createdAt: overrides.createdAt ?? 0,
    lastAccessedAt: overrides.lastAccessedAt ?? 0,
  };
  if (overrides.embeddings !== undefined) mem.embeddings = overrides.embeddings;
  if (overrides.embeddingModel !== undefined) mem.embeddingModel = overrides.embeddingModel;
  return mem;
}

/** 与查询向量 QUERY 的余弦相似度正好是 similarity 的单位向量 */
const QUERY = [1, 0];
const vec = (similarity: number) => [similarity, Math.sqrt(1 - similarity * similarity)];
const embedded = (id: string, similarity: number, overrides: Partial<Memory> = {}) =>
  makeMemory({ id, embeddings: [vec(similarity)], embeddingModel: MODEL, ...overrides });

function breakdownOf(scored: ScoredMemory[], id: string): ScoreBreakdown {
  const found = scored.find((item) => item.memory.id === id);
  if (!found) throw new Error(`memory ${id} not scored`);
  return found.breakdown;
}

describe('memory-scoring - calculateRecencyFactor', () => {
  test('刚刚访问过的记忆接近 1', () => {
    const now = 1_000_000_000;
    const memory = makeMemory({ lastAccessedAt: now });
    expect(calculateRecencyFactor(memory, now)).toBeCloseTo(1, 5);
  });

  test('30 天前的记忆约为 1/e', () => {
    const now = 1_000_000_000;
    const memory = makeMemory({ lastAccessedAt: now - 30 * MS_PER_DAY });
    expect(calculateRecencyFactor(memory, now)).toBeCloseTo(1 / Math.E, 4);
  });

  test('非常旧的记忆趋近 0', () => {
    const now = 1_000_000_000;
    const memory = makeMemory({ lastAccessedAt: now - 365 * MS_PER_DAY });
    const r = calculateRecencyFactor(memory, now);
    expect(r).toBeLessThan(0.001);
    expect(r).toBeGreaterThanOrEqual(0);
  });

  test('未来的 lastAccessedAt 视为 0 age 返回 1', () => {
    const now = 1_000_000_000;
    const memory = makeMemory({ lastAccessedAt: now + 10 * MS_PER_DAY });
    expect(calculateRecencyFactor(memory, now)).toBeCloseTo(1, 5);
  });
});

describe('memory-scoring - calculateSemanticSim', () => {
  test('任一为空返回 0', () => {
    expect(calculateSemanticSim(undefined, [1, 0])).toBe(0);
    expect(calculateSemanticSim([1, 0], undefined)).toBe(0);
    expect(calculateSemanticSim([], [1])).toBe(0);
  });

  test('维度不匹配返回 0', () => {
    expect(calculateSemanticSim([1, 0], [1, 0, 0])).toBe(0);
  });

  test('相同向量返回 1', () => {
    const v = [0.6, 0.8];
    expect(calculateSemanticSim(v, v)).toBeCloseTo(1, 5);
  });

  test('正交向量返回 0', () => {
    expect(calculateSemanticSim([1, 0], [0, 1])).toBeCloseTo(0, 5);
  });

  test('反向向量 clamp 到 0', () => {
    expect(calculateSemanticSim([1, 0], [-1, 0])).toBe(0);
  });

  test('结果 clamp 在 [0, 1]', () => {
    const a = [0.5, 0.5];
    const b = [0.5, 0.5];
    const sim = calculateSemanticSim(a, b);
    expect(sim).toBeGreaterThanOrEqual(0);
    expect(sim).toBeLessThanOrEqual(1);
  });

  test('支持 Float32Array', () => {
    const a = new Float32Array([1, 0]);
    const b = new Float32Array([1, 0]);
    expect(calculateSemanticSim(a, b)).toBeCloseTo(1, 5);
  });
});

describe('memory-scoring - calculateMaxSimilarity', () => {
  test('取查询分段与记忆分段两两之间最高的相似度', () => {
    const similarity = calculateMaxSimilarity([vec(0.2), vec(0.7)], [QUERY, [-1, 0]]);
    expect(similarity).toBeCloseTo(0.7, 5);
  });

  test('任一边没有向量时为 0', () => {
    expect(calculateMaxSimilarity([], [QUERY])).toBe(0);
    expect(calculateMaxSimilarity([vec(0.5)], [])).toBe(0);
  });
});

describe('memory-scoring - scoreMemoriesBatch：语义证据', () => {
  const now = 1_000 * MS_PER_DAY;
  const semantic = (
    memories: Memory[],
    extra: Partial<Parameters<typeof scoreMemoriesBatch>[1]> = {},
  ) =>
    scoreMemoriesBatch(memories, {
      chunkEntities: [],
      chunkEmbeddings: [QUERY],
      now,
      expectedModelVersion: MODEL,
      ...extra,
    });

  test('相似度达到准入线才越过注入阈值，越高相关度越高', () => {
    const scored = semantic([
      embedded('strong', SEMANTIC_CALIBRATION.full),
      embedded('admitted', SEMANTIC_CALIBRATION.admit + 0.02),
      embedded('weak', SEMANTIC_CALIBRATION.admit - 0.05),
      embedded('unrelated', 0.1),
    ]);
    expect(breakdownOf(scored, 'strong').total).toBeCloseTo(1, 5);
    expect(breakdownOf(scored, 'admitted').total).toBeGreaterThanOrEqual(DEFAULT_MIN_SCORE);
    expect(breakdownOf(scored, 'admitted').total).toBeLessThan(breakdownOf(scored, 'strong').total);
    expect(breakdownOf(scored, 'weak').total).toBeLessThan(DEFAULT_MIN_SCORE);
    expect(breakdownOf(scored, 'weak').total).toBeGreaterThan(0);
    expect(breakdownOf(scored, 'unrelated').total).toBe(0);
    expect(breakdownOf(scored, 'strong').scoringMode).toBe('semantic');
    expect(breakdownOf(scored, 'strong').similarity).toBeCloseTo(SEMANTIC_CALIBRATION.full, 5);
  });

  test('多条记忆同时相关时都能通过：不再只留下相似度最高的一条', () => {
    const scored = semantic([
      embedded('a', 0.6),
      embedded('b', 0.55),
      embedded('c', 0.5),
      embedded('d', 0.1),
    ]);
    const selected = selectByBudget(scored).map((memory) => memory.id);
    expect(selected).toEqual(['a', 'b', 'c']);
  });

  test('整批相似度抱团偏高时，准入线随本批的背景水平上移', () => {
    // 十条记忆都在 0.44 附近：没有哪条明显高于背景，都不该带出
    const crowd = Array.from({ length: 10 }, (_, index) => embedded(`crowd-${index}`, 0.44));
    for (const item of semantic(crowd)) {
      expect(item.breakdown.total).toBeLessThan(DEFAULT_MIN_SCORE);
    }
    // 其中一条明显高于背景时照常通过
    const scored = semantic([...crowd, embedded('standout', 0.62)]);
    expect(breakdownOf(scored, 'standout').total).toBeGreaterThanOrEqual(DEFAULT_MIN_SCORE);
  });

  test('记忆太少、估不出背景水平时只看绝对准入线', () => {
    const scored = semantic([embedded('a', 0.44), embedded('b', 0.44), embedded('c', 0.44)]);
    for (const item of scored) {
      expect(item.breakdown.total).toBeGreaterThanOrEqual(DEFAULT_MIN_SCORE);
    }
  });

  test('记忆提到本块出现的角色时，略低于准入线的语义命中也能通过', () => {
    const entities = [{ name: 'ヴァシリ', alternates: ['瓦西里'] }];
    const below = SEMANTIC_CALIBRATION.admit - 0.02;
    const scored = semantic(
      [
        embedded('about', below, { summary: '瓦西里的身份与口吻' }),
        embedded('other', below, { summary: '收获祭的习俗' }),
        embedded('filler', 0.1, { summary: '毒沼的生态' }),
      ],
      { chunkEntities: entities },
    );
    expect(breakdownOf(scored, 'about').total).toBeGreaterThanOrEqual(DEFAULT_MIN_SCORE);
    expect(breakdownOf(scored, 'other').total).toBeLessThan(DEFAULT_MIN_SCORE);
  });

  test('有语义向量的记忆不能只凭提到角色通过：剧情记忆顺带提到主角不该每块都带出', () => {
    const scored = semantic(
      [
        embedded('mention', 0.15, { summary: '瓦西里收到的匿名信' }),
        embedded('filler', 0.1, { summary: '毒沼的生态' }),
      ],
      { chunkEntities: [{ name: 'ヴァシリ', alternates: ['瓦西里'] }] },
    );
    expect(breakdownOf(scored, 'mention').total).toBeLessThan(DEFAULT_MIN_SCORE);
  });

  test('时间衰减只记录、不计入相关度', () => {
    const scored = semantic([
      embedded('fresh', 0.5, { lastAccessedAt: now }),
      embedded('old', 0.5, { lastAccessedAt: now - 300 * MS_PER_DAY }),
    ]);
    expect(breakdownOf(scored, 'fresh').total).toBe(breakdownOf(scored, 'old').total);
    expect(breakdownOf(scored, 'fresh').recency).toBeGreaterThan(
      breakdownOf(scored, 'old').recency,
    );
    expect(breakdownOf(scored, 'fresh').recencyWeighted).toBe(0);
  });

  test('单个查询向量（chunkEmbedding）与分段向量等价', () => {
    const memories = [embedded('a', 0.6)];
    const single = scoreMemoriesBatch(memories, {
      chunkEntities: [],
      chunkEmbedding: QUERY,
      now,
      expectedModelVersion: MODEL,
    });
    expect(single[0]!.breakdown.total).toBe(semantic(memories)[0]!.breakdown.total);
  });

  test('空数组返回空；结果保持输入顺序', () => {
    expect(semantic([])).toEqual([]);
    const scored = semantic([embedded('low', 0.1), embedded('high', 0.6), embedded('mid', 0.5)]);
    expect(scored.map((item) => item.memory.id)).toEqual(['low', 'high', 'mid']);
  });
});

describe('memory-scoring - scoreMemoriesBatch：原文写法触发', () => {
  const now = 1_000 * MS_PER_DAY;

  test('记忆里单独写出的原文写法出现在本块原文里：语义相似度再低也带出', () => {
    const scored = scoreMemoriesBatch(
      [
        embedded('honorific', 0.12, {
          summary: '敬称与称呼的翻译约定',
          content: 'ヴァシリ殿 → 瓦西里阁下',
        }),
        embedded('unrelated', 0.12, { summary: '魔導列車 译作「魔导列车」' }),
      ],
      {
        chunkEntities: [{ name: 'ヴァシリ', alternates: ['瓦西里'] }],
        chunkText: '「ヴァシリ殿、もう一本お願いします」',
        chunkEmbeddings: [QUERY],
        now,
        expectedModelVersion: MODEL,
      },
    );
    const hit = breakdownOf(scored, 'honorific');
    expect(hit.matchedPhrase).toBe('ヴァシリ殿');
    expect(hit.keyword).toBe(1);
    expect(hit.total).toBe(1);
    expect(breakdownOf(scored, 'unrelated').matchedPhrase).toBeUndefined();
    expect(breakdownOf(scored, 'unrelated').total).toBeLessThan(DEFAULT_MIN_SCORE);
  });

  test('写法越长越确定：两个字的摘要写法也能通过，但排在更长的写法之后', () => {
    const scored = scoreMemoriesBatch(
      [
        makeMemory({ id: 'short', summary: '朗報 译作「好消息」' }),
        makeMemory({ id: 'long', summary: 'お嫁さん 统一译作「媳妇」' }),
      ],
      { chunkEntities: [], chunkText: '【朗報】新しいお嫁さんが来た。', now },
    );
    expect(breakdownOf(scored, 'short').total).toBeGreaterThanOrEqual(DEFAULT_MIN_SCORE);
    expect(breakdownOf(scored, 'long').total).toBeGreaterThan(breakdownOf(scored, 'short').total);
  });

  test('章节标题也算正在翻译的原文：标题里的写法同样触发', () => {
    const scored = scoreMemoriesBatch(
      [makeMemory({ id: 'pov', summary: '视角标记', content: '《別視点》→《另一视角》' })],
      { chunkEntities: [], rawQuery: '第44話《別視点》', chunkText: '本文には出てこない。', now },
    );
    expect(breakdownOf(scored, 'pov').matchedPhrase).toBe('別視点');
  });

  test('记忆里原样写着本章标题时带出：章节梗概类的记忆', () => {
    const scored = scoreMemoriesBatch(
      [
        makeMemory({ id: 'recap', summary: 'English heading 的梗概' }),
        makeMemory({ id: 'other', summary: 'Another heading 的梗概' }),
      ],
      { chunkEntities: [], rawQuery: '原始名称\nEnglish heading', chunkText: 'Shared source', now },
    );
    expect(breakdownOf(scored, 'recap').total).toBeGreaterThanOrEqual(DEFAULT_MIN_SCORE);
    expect(breakdownOf(scored, 'recap').matchedPhrase).toBe('English heading');
    expect(breakdownOf(scored, 'other').total).toBe(0);
  });

  test('翻译时章节标题不做模糊的部分匹配：只重合两三个字不算证据', () => {
    const scored = scoreMemoriesBatch(
      [makeMemory({ id: 'plot', summary: '第五百一十六话梗概：商队遇袭' })],
      { chunkEntities: [], rawQuery: '第五百一十话', chunkText: '街道は霧に包まれていた。', now },
    );
    expect(breakdownOf(scored, 'plot').total).toBe(0);
  });
});

describe('memory-scoring - scoreMemoriesBatch：没有语义向量时', () => {
  const now = 1_000 * MS_PER_DAY;
  const entities = [
    { name: 'ヴァシリ', alternates: ['瓦西里'] },
    { name: 'レイン', alternates: ['雷因'] },
  ];
  const pool = [
    makeMemory({ id: 'about', summary: '瓦西里的身份与口吻', content: '退役的老骑士。' }),
    makeMemory({ id: 'hero-1', summary: '雷因的故乡', content: '村子被烧毁。' }),
    makeMemory({ id: 'hero-2', summary: '雷因的噩梦', content: '梦见故乡。' }),
    makeMemory({ id: 'hero-3', summary: '雷因的魔力', content: '远超常人。' }),
    makeMemory({ id: 'hero-4', summary: '雷因登记为冒险者', content: '由前台办理。' }),
    makeMemory({ id: 'other', summary: '收获祭的习俗', content: '放河灯。' }),
    makeMemory({ id: 'convention', summary: 'お嫁さん 统一译作「媳妇」' }),
  ];

  test('整批降级：摘要提到本块里少见的角色即可带出，只提到主角的不带', () => {
    const scored = scoreMemoriesBatch(pool, {
      chunkEntities: entities,
      chunkText: 'ヴァシリとレインは、新しいお嫁さんの話をしていた。',
      now,
    });
    expect(breakdownOf(scored, 'about').scoringMode).toBe('fallback');
    expect(breakdownOf(scored, 'about').semantic).toBe(0);
    expect(breakdownOf(scored, 'about').total).toBeGreaterThanOrEqual(DEFAULT_MIN_SCORE);
    expect(breakdownOf(scored, 'hero-1').total).toBeLessThan(DEFAULT_MIN_SCORE);
    expect(breakdownOf(scored, 'other').total).toBe(0);
    expect(breakdownOf(scored, 'convention').total).toBeGreaterThanOrEqual(0.8);
  });

  test('旧的访问时间不影响带出：很久没用过的翻译约定照样命中', () => {
    const old = makeMemory({
      id: 'old',
      summary: '【朗報】译作【好消息】',
      lastAccessedAt: now - 400 * MS_PER_DAY,
    });
    const scored = scoreMemoriesBatch([old], {
      chunkEntities: [],
      chunkText: '【朗報・速報】帰ってきた。',
      now,
    });
    expect(selectByBudget(scored).map((memory) => memory.id)).toEqual(['old']);
  });

  test('查询有向量时，缺向量或向量版本过期的记忆逐条按字面证据打分', () => {
    const scored = scoreMemoriesBatch(
      [
        makeMemory({ id: 'missing', summary: '瓦西里的身份与口吻' }),
        makeMemory({
          id: 'stale',
          summary: '瓦西里收到的匿名信',
          embeddings: [vec(0.9)],
          embeddingModel: 'old-model',
        }),
        embedded('embedded', 0.6, { summary: '古代遗迹的封印' }),
        embedded('filler', 0.1, { summary: '毒沼的生态' }),
      ],
      {
        chunkEntities: [{ name: 'ヴァシリ', alternates: ['瓦西里'] }],
        chunkText: 'ヴァシリが剣の柄に手をかけた。',
        chunkEmbeddings: [QUERY],
        now,
        expectedModelVersion: MODEL,
      },
    );
    expect(breakdownOf(scored, 'missing').scoringMode).toBe('fallback');
    expect(breakdownOf(scored, 'missing').total).toBeGreaterThanOrEqual(DEFAULT_MIN_SCORE);
    // 过期向量不参与：0.9 的相似度来自另一个向量空间
    expect(breakdownOf(scored, 'stale').scoringMode).toBe('fallback');
    expect(breakdownOf(scored, 'stale').semantic).toBe(0);
    expect(breakdownOf(scored, 'embedded').scoringMode).toBe('semantic');
  });

  test('没有任何证据的记忆不会只因为刚访问过而带出', () => {
    const scored = scoreMemoriesBatch(
      [makeMemory({ id: 'fresh', summary: '收获祭的习俗', lastAccessedAt: now })],
      { chunkEntities: entities, chunkText: 'ヴァシリが笑った。', now },
    );
    expect(scored[0]!.breakdown.total).toBe(0);
  });
});

describe('memory-scoring - scoreMemoriesBatch：搜索记忆（只有查询、没有原文）', () => {
  const now = 1_000 * MS_PER_DAY;

  test('查询与摘要字面重合的程度作为字面证据', () => {
    const scored = scoreMemoriesBatch(
      [
        makeMemory({ id: 'exact', summary: '银之盾小队的成员' }),
        makeMemory({ id: 'partial', summary: '银之弓的来历' }),
        makeMemory({ id: 'none', summary: '毒沼的生态' }),
      ],
      { chunkEntities: [], rawQuery: '银之盾', now },
    );
    expect(breakdownOf(scored, 'exact').total).toBeGreaterThan(
      breakdownOf(scored, 'partial').total,
    );
    expect(breakdownOf(scored, 'exact').total).toBeGreaterThanOrEqual(DEFAULT_MIN_SCORE);
    expect(breakdownOf(scored, 'none').total).toBe(0);
  });

  test('直接搜原文写法：记忆正文里单独写出的写法按原文写法命中', () => {
    const scored = scoreMemoriesBatch(
      [
        makeMemory({ id: 'ranks', summary: '冒险者等级', content: 'シルバー（白银级）' }),
        makeMemory({ id: 'other', summary: '龙族的称呼', content: 'ドラゴン → 龙' }),
      ],
      { chunkEntities: [], rawQuery: 'シルバーランク', now },
    );
    expect(breakdownOf(scored, 'ranks').matchedPhrase).toBe('シルバー');
    expect(breakdownOf(scored, 'ranks').total).toBeGreaterThan(breakdownOf(scored, 'other').total);
  });

  test('语义与字面取较强的一项', () => {
    const scored = scoreMemoriesBatch(
      [
        embedded('semantic-only', 0.6, { summary: '毒沼的生态' }),
        embedded('literal-only', 0.1, { summary: '银之盾小队的成员' }),
      ],
      {
        chunkEntities: [],
        rawQuery: '银之盾',
        chunkEmbeddings: [QUERY],
        now,
        expectedModelVersion: MODEL,
      },
    );
    expect(breakdownOf(scored, 'semantic-only').total).toBeGreaterThanOrEqual(DEFAULT_MIN_SCORE);
    expect(breakdownOf(scored, 'literal-only').total).toBeGreaterThanOrEqual(DEFAULT_MIN_SCORE);
  });
});

describe('memory-scoring - selectTopRelevant / selectByBudget', () => {
  function scored(
    id: string,
    total: number,
    extra: Partial<ScoreBreakdown> & { summary?: string; lastAccessedAt?: number } = {},
  ): ScoredMemory {
    const { summary, lastAccessedAt, ...breakdown } = extra;
    return {
      memory: makeMemory({ id, summary: summary ?? id, lastAccessedAt: lastAccessedAt ?? 0 }),
      breakdown: {
        version: 2,
        scoringMode: 'semantic',
        semantic: total,
        keyword: 0,
        recency: 0,
        semanticWeighted: total,
        keywordWeighted: 0,
        recencyWeighted: 0,
        total,
        ...breakdown,
      },
    };
  }
  const phraseOnly = (id: string, total: number) =>
    scored(id, total, {
      semantic: 0,
      semanticWeighted: 0,
      keyword: total,
      keywordWeighted: total,
      matchedPhrase: id,
    });

  test('低于阈值的不选，其余按相关度从高到低', () => {
    const result = selectTopRelevant([scored('low', 0.2), scored('mid', 0.5), scored('high', 0.9)]);
    expect(result.map((item) => item.memory.id)).toEqual(['high', 'mid']);
  });

  test('相关度相同时，最近访问过的排前面', () => {
    const result = selectTopRelevant([
      scored('old', 0.8, { lastAccessedAt: 100 }),
      scored('fresh', 0.8, { lastAccessedAt: 900 }),
    ]);
    expect(result.map((item) => item.memory.id)).toEqual(['fresh', 'old']);
  });

  test('条数不超过上限', () => {
    const many = Array.from({ length: 12 }, (_, index) => scored(`m${index}`, 0.9 - index * 0.01));
    expect(selectTopRelevant(many)).toHaveLength(8);
    expect(selectTopRelevant(many, DEFAULT_MIN_SCORE, 3).map((item) => item.memory.id)).toEqual([
      'm0',
      'm1',
      'm2',
    ]);
  });

  test('只靠原文写法带出的记忆有条数上限，不挤掉语义命中的记忆', () => {
    const phrases = Array.from({ length: 10 }, (_, index) => phraseOnly(`phrase-${index}`, 1));
    const semantic = [scored('plot-a', 0.6), scored('plot-b', 0.5), scored('plot-c', 0.4)];
    const ids = selectTopRelevant([...phrases, ...semantic]).map((item) => item.memory.id);
    expect(ids.filter((id) => id.startsWith('phrase-'))).toHaveLength(PHRASE_ONLY_CAP);
    expect(ids).toEqual(expect.arrayContaining(['plot-a', 'plot-b', 'plot-c']));
  });

  test('语义也达标的原文写法命中不占「只靠原文写法」的名额', () => {
    const both = Array.from({ length: 6 }, (_, index) =>
      scored(`both-${index}`, 1, { semantic: 0.6, keyword: 1, matchedPhrase: 'x' }),
    );
    expect(selectTopRelevant(both)).toHaveLength(6);
  });

  test('自定义阈值：调高后只留更确定的', () => {
    const result = selectTopRelevant([scored('a', 0.9), scored('b', 0.45)], 0.5);
    expect(result.map((item) => item.memory.id)).toEqual(['a']);
  });

  test('selectByBudget 按字符预算贪心填充：放不下的跳过，后面放得下的照常选', () => {
    const items = [
      scored('a', 0.9, { summary: 'x'.repeat(60) }),
      scored('b', 0.8, { summary: 'y'.repeat(60) }),
      scored('c', 0.7, { summary: 'z'.repeat(20) }),
    ];
    expect(selectByBudget(items, 100).map((memory) => memory.id)).toEqual(['a', 'c']);
  });

  test('selectByBudget 遵守硬性条数上限与自定义计费', () => {
    const items = [scored('a', 0.9), scored('b', 0.8), scored('c', 0.7)];
    expect(selectByBudget(items, 1000, 2).map((memory) => memory.id)).toEqual(['a', 'b']);
    expect(
      selectByBudget(items, 25, 10, DEFAULT_MIN_SCORE, undefined, () => 10).map(
        (memory) => memory.id,
      ),
    ).toEqual(['a', 'b']);
  });

  test('空输入返回空', () => {
    expect(selectTopRelevant([])).toEqual([]);
    expect(selectByBudget([])).toEqual([]);
  });
});

describe('memory-scoring - calculateQueryKeywordScore (CJK 部分匹配)', () => {
  test('完整字面匹配返回 1.0', () => {
    const memory = makeMemory({ summary: '闇のマリアンヌ 的暗黑人格设定' });
    const score = calculateQueryKeywordScore('闇のマリアンヌ', memory);
    expect(score).toBeCloseTo(1, 5);
  });

  test('章节数字标识符只允许精确 token 命中', () => {
    const memory = makeMemory({ summary: '516话 对空迎击战' });

    expect(calculateQueryKeywordScore('516', memory)).toBeCloseTo(1, 5);
    expect(calculateQueryKeywordScore('510', memory)).toBe(0);
  });

  test('全角章节编号与半角编号视为同一 token', () => {
    const memory = makeMemory({ summary: '516话 对空迎击战' });
    expect(calculateQueryKeywordScore('５１６', memory)).toBeCloseTo(1, 5);
  });

  test('部分匹配按最长公共子串 / 单元长度返回分数', () => {
    // memory 里只有 "闇の",query 是 "闇のマリアンヌ"(7 字)。
    // 最长公共子串 = "闇の"(2 字),得分 2/7 ≈ 0.286。
    const memory = makeMemory({ summary: '暗黑人格翻译规则:闇の[角色名]统一译为暗黑[角色名]' });
    const score = calculateQueryKeywordScore('闇のマリアンヌ', memory);
    expect(score).toBeCloseTo(2 / 7, 3);
  });

  test('多单元 query 取每个单元的部分匹配平均', () => {
    // query 切成 3 个单元:"闇のマリアンヌ"(7)/"应该怎么翻译"(6)/"有没有统一规则"(7)
    // memory 里有 "闇の"(2/7)/"翻译"(2/6)/"规则"(2/7)
    const memory = makeMemory({ summary: '翻译规则:闇の[角色名]统一译为暗黑[角色名]' });
    const score = calculateQueryKeywordScore('闇のマリアンヌ 应该怎么翻译，有没有统一规则', memory);
    // 期望平均 ≈ (2/7 + 2/6 + 2/7) / 3 ≈ 0.302
    expect(score).toBeGreaterThan(0.25);
    expect(score).toBeLessThan(0.4);
  });

  test('完全无共同字符返回 0', () => {
    const memory = makeMemory({ summary: '完全不相关的内容' });
    const score = calculateQueryKeywordScore('abc123', memory);
    expect(score).toBe(0);
  });

  test('空 query 或空 memory 返回 0', () => {
    const memory = makeMemory({ summary: '内容' });
    expect(calculateQueryKeywordScore('', memory)).toBe(0);
    const empty = makeMemory({ summary: '' });
    expect(calculateQueryKeywordScore('query', empty)).toBe(0);
  });

  test('没有嵌入时，部分字面匹配的搜索也能越过默认阈值', () => {
    // 回归测试:LLM 报告的 "闇のマリアンヌ 应该怎么翻译" 这种自然语言查询,
    // memory 里只有部分字面(闇の / 翻译)时应能过 DEFAULT_MIN_SCORE
    const now = 1_000_000_000;
    const memory = makeMemory({
      summary: '暗黑人格翻译规则:闇の[角色名]统一译为暗黑[角色名]',
      lastAccessedAt: now,
    });
    const [scored] = scoreMemoriesBatch([memory], {
      chunkEntities: [],
      rawQuery: '闇のマリアンヌ 应该怎么翻译 有没有统一规则',
      now,
    });
    expect(scored!.breakdown.total).toBeGreaterThanOrEqual(DEFAULT_MIN_SCORE);
  });

  test('summary 命中比 content-only 命中得分高(检索标题权重 2x)', () => {
    // 两条 memory 都含 "闇のマリアンヌ" 字面,但一条在 summary、一条在 content。
    // summary 命中应稳定排到前面 —— 这是 "summary 是检索标题" 的直接体现。
    const summaryMatch = makeMemory({
      id: 'sum',
      summary: '闇のマリアンヌ 的翻译规则',
      content: '无关内容 xxxx',
    });
    const contentMatch = makeMemory({
      id: 'cnt',
      summary: '无关标题',
      content: '这里提到了 闇のマリアンヌ 但只是顺带',
    });

    const sumScore = calculateQueryKeywordScore('闇のマリアンヌ', summaryMatch);
    const cntScore = calculateQueryKeywordScore('闇のマリアンヌ', contentMatch);

    // summary 命中得满分 1.0,content-only 命中按 0.5 折算
    expect(sumScore).toBeCloseTo(1.0, 3);
    expect(cntScore).toBeCloseTo(0.5, 3);
    expect(sumScore).toBeGreaterThan(cntScore);
  });

  test('复合 query 按标点拆分,子 query 取 max', () => {
    // query 是两个子问题,memory 只覆盖其中一个。拆分取 max 后,分数
    // 应该等于命中那个子问题的得分,而不是被不相关子问题稀释的平均。
    const memoryAboutTitle = makeMemory({
      id: 'title',
      summary: '瓦西里的称号 / 异常者 / イレギュラー 统一翻译',
    });
    const q = '瓦西里的称号是什么，他和芬恩是什么关系';
    const score = calculateQueryKeywordScore(q, memoryAboutTitle);

    // 子 query "瓦西里的称号是什么" 在 memory summary 里完整命中 "瓦西里的称号"(6/9),
    // 大大高于不拆分时 "关系" 子问题稀释后的平均分。
    expect(score).toBeGreaterThan(0.6);
  });

  test('复合 query 下覆盖子问题的 memory 比被稀释前分数更高', () => {
    // 以前没拆分时,query 整句的 units 在 memory 上做平均命中率很低。
    // 拆分后,每个子问题单独打分取 max,至少能反映 memory 实际相关的那一面。
    const memA = makeMemory({
      id: 'rel',
      summary: '瓦西里与芬恩的师徒关系 / 翻译要点',
    });
    const q = '瓦西里的称号是什么，他和芬恩是什么关系';
    const score = calculateQueryKeywordScore(q, memA);
    // memA 覆盖 "关系" 子问题的部分字面,分数应在合理水平(>= 0.3)。
    // 不强制 > 0.4 —— "他和芬恩是什么关系" 单元只能匹到 memory 里 "芬恩"
    // 或 "关系"(2/9 ≈ 0.222);"瓦西里的称号是什么" 匹 "瓦西里"(3/9 ≈ 0.333)。
    // 拆分取 max ≈ 0.333,仍高于不拆分时的混合平均 ~0.28。
    expect(score).toBeGreaterThanOrEqual(0.3);
  });

  test('精准命中 summary 的 memory 在复合 query 下分数明显更高', () => {
    // 当 memory summary 完全匹配某个子问题时,分数应显著高于只沾一点边的 memory
    const preciseMatch = makeMemory({
      id: 'precise',
      summary: '瓦西里的称号是什么', // 和子问题字面一致
    });
    const partialMatch = makeMemory({
      id: 'partial',
      summary: '瓦西里与芬恩的师徒关系',
    });
    const q = '瓦西里的称号是什么，他和芬恩是什么关系';
    const preciseScore = calculateQueryKeywordScore(q, preciseMatch);
    const partialScore = calculateQueryKeywordScore(q, partialMatch);

    // precise 能完整命中子问题 "瓦西里的称号是什么" → 满分 1.0
    expect(preciseScore).toBeCloseTo(1.0, 3);
    // partial 只能部分命中 → 明显更低
    expect(preciseScore).toBeGreaterThan(partialScore + 0.5);
  });
});
