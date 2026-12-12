import './setup';
import { describe, it, expect, vi, afterEach } from 'vitest';
import { chapterTranslationFixture, translationChapter } from './chapter-translation-fixture';
import { ChapterEmbeddingService } from '../services/chapter-embedding-service';
import { EmbeddingService, MODEL_VERSION } from '../services/embedding-service';
import { findSourcePhraseMatch } from '../services/memory-evidence';
import { getDB } from '../utils/indexed-db';
import { MEMORY_EMBEDDING_VERSION } from '../utils/memory-embedding-lookup';

afterEach(() => vi.restoreAllMocks());
const queryVector = new Float32Array([1, 0]);
const other = new Float32Array([0, 1]);
async function fixture() {
  const chapter = translationChapter('c37', 'para');
  chapter.title = 'セリカの葛藤';
  chapter.content![0]!.text = '窓の外は雨だった。'.repeat(13);
  chapter.content!.push({
    ...chapter.content![0]!,
    id: 'p2',
    text: '友人と家族の間で迷う。'.repeat(10),
  });
  await chapterTranslationFixture([chapter]);
  vi.spyOn(EmbeddingService, 'isReady').mockReturnValue(true);
  vi.spyOn(EmbeddingService, 'embed').mockResolvedValue(queryVector);
  return vi
    .spyOn(EmbeddingService, 'embedBatch')
    .mockImplementation((texts) => Promise.resolve(texts.map(() => other)));
}
describe('本地检索增强', () => {
  it('短触发词只在显式指定后生效，支持多个写法', () => {
    const memory = { summary: '人称', content: '规则「俺」；銀貨' };
    expect(findSourcePhraseMatch(memory, '俺は行く')).toBeNull();
    memory.content += '\n@trigger 俺, 銀貨、銅貨';
    expect(findSourcePhraseMatch(memory, '俺は行く')?.phrase).toBe('俺');
    expect(findSourcePhraseMatch(memory, '銅貨を拾った')?.phrase).toBe('銅貨');
    expect(findSourcePhraseMatch(memory, '金貨を拾った')).toBeNull();
  });
  it('短触发词不能盖过已有的长写法，显式指定时仍可命中条目名', () => {
    const memory = { summary: '称呼', content: '「ヴァシリ殿」译为「瓦西里阁下」\n@trigger 俺' };
    expect(findSourcePhraseMatch(memory, '俺はヴァシリ殿に会いに行く。')).toEqual({
      phrase: 'ヴァシリ殿',
      length: 5,
      field: 'content',
    });
    expect(findSourcePhraseMatch(memory, '俺は行く。', ['俺'])?.phrase).toBe('俺');
  });
  it('摘要与显式触发词同时命中时，取最长写法，同长时优先摘要', () => {
    const memory = { summary: 'ヴァシリ殿', content: '@trigger 俺、ヴァシリ殿' };
    expect(findSourcePhraseMatch(memory, '俺はヴァシリ殿に会いに行く。')?.field).toBe('summary');
    memory.content = '@trigger 俺、ヴァシリ殿に';
    expect(findSourcePhraseMatch(memory, '俺はヴァシリ殿に会いに行く。')?.phrase).toBe(
      'ヴァシリ殿に',
    );
  });
  it('原标题单独编码，摘要包含跨段信息，精确命中不会被低相似度过滤', async () => {
    const embed = await fixture();
    await ChapterEmbeddingService.embedChapter('c37');
    expect(embed.mock.calls.flatMap(([texts]) => texts)).toContain('セリカの葛藤');
    const rows = await ChapterEmbeddingService.getChunksForChapter('c37');
    const title = rows.find((x) => x.kind === 'title')!;
    expect(title.overview?.summary).toContain('友人');
    expect(title.overview?.titleVector).toEqual([0, 1]);
    expect(title.overview?.summaryVector).toEqual([0, 1]);
    expect(
      (await ChapterEmbeddingService.queryChapters('fixture-book', 'セリカの葛藤'))[0]?.score,
    ).toBe(1);
  });
  it('跨段摘要可以单独找到章节', async () => {
    const embed = await fixture();
    embed.mockImplementation((texts) =>
      Promise.resolve(
        texts.map((text) => (text.includes('友人') && text.includes('窓') ? queryVector : other)),
      ),
    );
    await ChapterEmbeddingService.embedChapter('c37');
    expect(
      (await ChapterEmbeddingService.queryChapters('fixture-book', '内心的挣扎'))[0]?.chapter_id,
    ).toBe('c37');
  });
  it('按章节 ID 使用同书记忆摘要的当前向量，忽略其他书的记忆', async () => {
    await fixture();
    await ChapterEmbeddingService.embedChapter('c37');
    const db = await getDB();
    const memory = {
      id: 'm',
      bookId: 'fixture-book',
      summary: '剧情梗概',
      content: '@chapter c37',
      createdAt: 1,
      lastAccessedAt: 1,
      embeddingModel: MEMORY_EMBEDDING_VERSION,
      embeddings: [
        [1, 0],
        [0, 1],
      ],
    };
    await db.put('memories', memory);
    await db.put('memories', {
      ...memory,
      id: 'other',
      bookId: 'other-book',
      updatedAt: 10,
      embeddings: [[0, 1]],
    });
    expect(
      (await ChapterEmbeddingService.queryChapters('fixture-book', '内心的挣扎'))[0]?.chapter_id,
    ).toBe('c37');
  });
  it('升级 v2 缓存仅计算标题和摘要，继续复用正文', async () => {
    const embed = await fixture();
    await ChapterEmbeddingService.embedChapter('c37');
    const db = await getDB();
    for (const row of await ChapterEmbeddingService.getChunksForChapter('c37')) {
      delete row.overview;
      await db.put(
        'chapter-embeddings',
        { ...row, model: MODEL_VERSION + '@cs100-source-v2' },
        row.chapterId + ':' + row.kind + ':' + row.chunkIndex,
      );
    }
    embed.mockClear();
    await ChapterEmbeddingService.embedChapter('c37');
    expect(embed.mock.calls.flatMap(([texts]) => texts)).toHaveLength(2);
  });
  it('只用最新梗概，忽略旧版向量，补写向量后重查不再复用旧快照', async () => {
    const { MemoryService } = await import('../services/memory-service');
    await fixture();
    await ChapterEmbeddingService.embedChapter('c37');
    const db = await getDB();
    const memory = {
      id: 'older',
      bookId: 'fixture-book',
      summary: '梗概',
      content: '@chapter c37',
      createdAt: 1,
      lastAccessedAt: 1,
      embeddingModel: MEMORY_EMBEDDING_VERSION,
      embeddings: [[1, 0]],
    };
    await db.put('memories', memory);
    await db.put('memories', { ...memory, id: 'newer', updatedAt: 2, embeddingModel: 'old' });
    const query = () => ChapterEmbeddingService.queryChapters('fixture-book', '内心的挣扎');
    expect(await query()).toEqual([]);
    await MemoryService.updateMemoryEmbeddingOnly('newer', [[1, 0]], MEMORY_EMBEDDING_VERSION);
    expect((await query())[0]?.chapter_id).toBe('c37');
  });
});

it('只从前 24 章选至多 8 章重排，给摘要命中留位置，最后再截取一章', async () => {
  const { LocalReranker } = await import('../services/local-reranker');
  const chapters = Array.from({ length: 25 }, (_, i) => ({
    ...translationChapter('pool' + i, 'p' + i),
    title: '候选' + i,
  }));
  await chapterTranslationFixture(chapters);
  vi.spyOn(EmbeddingService, 'isReady').mockReturnValue(true);
  vi.spyOn(EmbeddingService, 'embed').mockResolvedValue(queryVector);
  const vector = (cosine: number) => [cosine, Math.sqrt(1 - cosine ** 2)];
  for (const [i, ch] of chapters.entries()) {
    await ChapterEmbeddingService.writeChunksForChapter(ch.id, 'fixture-book', [
      {
        kind: 'title',
        chunkIndex: 0,
        vector: vector(0.92 - i * 0.01),
        textSnippet: ch.title,
        overview: { summary: '摘录' + i, summaryVector: vector(i >= 23 ? 0.42 : 0) },
      },
    ]);
  }
  vi.spyOn(LocalReranker, 'enabled', 'get').mockReturnValue(true);
  const rank = vi.spyOn(LocalReranker, 'predict').mockResolvedValue(null);
  const hits = await ChapterEmbeddingService.queryChapters('fixture-book', '御前断罪', 1);
  expect(hits).toHaveLength(1);
  const passages = rank.mock.calls[0]![1];
  expect(passages).toHaveLength(8);
  expect(passages).toContain('候选23\n摘录23');
  expect(passages).not.toContain('候选24\n摘录24');
});

it('模糊章节在最终门槛前精排，保护精确标题、保留限额，加载失败回退', async () => {
  const { LocalReranker } = await import('../services/local-reranker');
  const chapters = ['登场', '审判'].map((title, i) => ({
    ...translationChapter('c' + i, 'para' + i),
    title,
  }));
  await chapterTranslationFixture(chapters);
  vi.spyOn(EmbeddingService, 'isReady').mockReturnValue(true);
  vi.spyOn(EmbeddingService, 'embed').mockResolvedValue(queryVector);
  vi.spyOn(EmbeddingService, 'embedBatch').mockImplementation((texts) =>
    Promise.resolve(texts.map(() => other)),
  );
  for (const [i, c] of chapters.entries())
    await ChapterEmbeddingService.writeChunksForChapter(c.id, 'fixture-book', [
      {
        kind: 'content',
        chunkIndex: 0,
        vector: i === 0 ? [0.36, 0.93] : [0.23, 0.97],
        textSnippet: '皇女' + c.title,
      },
    ]);
  vi.spyOn(LocalReranker, 'enabled', 'get').mockReturnValue(true);
  const rank = vi.spyOn(LocalReranker, 'predict').mockResolvedValue([-4, 4]);
  const query = (q: string) => ChapterEmbeddingService.queryChapters('fixture-book', q, 1);
  expect((await query('登场'))[0]?.chapter_id).toBe('c0');
  expect(rank).not.toHaveBeenCalled();
  expect((await query('御前断罪'))[0]?.chapter_id).toBe('c1');
  expect(rank).toHaveBeenCalledTimes(1);
  for (const text of ['第三皇女御前断罪', '三人目睹暴行']) {
    await query(text);
    expect(rank).toHaveBeenLastCalledWith(text, expect.any(Array));
  }
  await query('第3章');
  expect(rank).toHaveBeenCalledTimes(3);
  rank.mockRejectedValue(new Error('download'));
  expect((await query('御前断罪'))[0]?.chapter_id).toBe('c0');
});

it('人物头衔和剧情中的数字不能冒充章号，显式章号仍受保护', async () => {
  const embed = await fixture();
  embed.mockImplementation((texts) => Promise.resolve(texts.map(() => queryVector)));
  await ChapterEmbeddingService.embedChapter('c37');
  const score = async (q: string) =>
    (await ChapterEmbeddingService.queryChapters('fixture-book', q))[0]?.score ?? 0;
  const baseline = await score('皇女御前断罪');
  expect(await score('第三皇女御前断罪')).toBeCloseTo(baseline);
  expect(await score('三人目睹暴行')).toBeCloseTo(baseline);
  expect(await score('第3章')).toBeLessThan(baseline);
});

it('旧约定仅给翻译补齐明确的短原文，不改变主动搜索、正文或已有标记', async () => {
  const { scoreMemoriesBatch } = await import('../services/memory-scoring');
  const content = 'ユキ自称「僕」，译作「我」。白銅、青銅 分別譯為白铜、青铜。';
  const memory = Object.freeze({
    id: 'm',
    bookId: 'b',
    summary: '翻译约定',
    content,
    createdAt: 1,
    lastAccessedAt: 1,
  });
  function matched(chunkText: string, body = content, name = '') {
    return scoreMemoriesBatch([{ ...memory, content: body }], {
      now: 1,
      chunkText,
      chunkEntities: name ? [{ name, alternates: [] }] : [],
    })[0]!.breakdown.matchedPhrase;
  }
  expect(matched('僕だ')).toBe('僕');
  expect(matched('青銅の扉')).toBe('青銅');
  const mapping = '2. 金属：白銅→白铜、青銅→青铜、鉄鉱石→铁矿石';
  expect(matched('青銅の扉', mapping)).toBe('青銅');
  expect(matched('青铜的门', mapping)).toBeUndefined();
  expect(matched('青銅の扉', '青銅→青铜')).toBeUndefined();
  expect(matched('青銅の扉', '青銅→青铜、白銅→')).toBeUndefined();
  expect(matched('青銅の扉', mapping + '\n@trigger 白銅')).toBeUndefined();
  expect(matched('青銅の扉', '@chapter c1\n' + mapping)).toBeUndefined();
  expect(matched('我拿着青铜')).toBeUndefined();
  expect(matched('僕だ', content, '僕')).toBeUndefined();
  expect(matched('僕だ', content + '\n@trigger 私')).toBeUndefined();
  expect(matched('僕だ', '@chapter abcdef12\n' + content)).toBeUndefined();
  expect(matched('僕だ', '不要把「僕」译作「我」。')).toBeUndefined();
  expect(matched('僕だ', 'ユキ不自称「僕」，译作「我」。')).toBeUndefined();
  expect(matched('僕だ', '「僕」译作「」')).toBeUndefined();
  expect(matched('青銅の扉', '白銅、青銅 分別譯為白铜、青铜。\n@trigger 金')).toBeUndefined();
  expect(matched('青銅の扉', '白銅、青銅 分别译作白铜。')).toBeUndefined();
  expect(matched('僕だ', '「僕」只是普通剧情中的台词。')).toBeUndefined();
  expect(
    scoreMemoriesBatch([memory], { now: 1, rawQuery: '僕だ', chunkEntities: [] })[0]!.breakdown
      .matchedPhrase,
  ).toBeUndefined();
});

it.each([false, true])(
  '27 个翻译片段中人称和货币覆盖 9 处必要记忆，显式标记 %s',
  async (explicit) => {
    const { EVAL_MEMORIES, EVAL_CHUNKS, EVAL_CHARACTERS, EVAL_TERMS } =
      await import('../../scripts/embedding-eval/dataset');
    const {
      scoreMemoriesBatch,
      selectByBudget,
      DEFAULT_CHAR_BUDGET,
      HARD_ITEM_CAP,
      DEFAULT_MIN_SCORE,
    } = await import('../services/memory-scoring');
    const triggers = new Map([
      ['m-first-person', '俺'],
      ['m-money', '銅貨、銀貨、金貨'],
    ]);
    const memories = EVAL_MEMORIES.filter((m) => triggers.has(m.id)).map((m) => ({
      ...m,
      bookId: 'b',
      createdAt: 1,
      lastAccessedAt: 1,
      content: explicit ? m.content + '\n@trigger ' + triggers.get(m.id) : m.content,
      embeddings: [[0, 1]], // 语义没有命中时，验证显式原文词的兜底召回
    }));
    let needed = 0;
    for (const { text, gold, optional } of EVAL_CHUNKS) {
      const chunkEntities = [...EVAL_CHARACTERS, ...EVAL_TERMS]
        .filter((e) => text.includes(e.name))
        .map((e) => ({ name: e.name, alternates: [e.translation] }));
      const scored = scoreMemoriesBatch(memories, {
        chunkEntities,
        chunkText: text,
        now: 1,
        chunkEmbeddings: [new Float32Array([1, 0])],
      });
      const hits = selectByBudget(
        scored,
        DEFAULT_CHAR_BUDGET,
        HARD_ITEM_CAP,
        DEFAULT_MIN_SCORE,
      ).map((m) => m.id);
      const expected = gold.filter((id) => triggers.has(id));
      needed += expected.length;
      expect(hits).toEqual(expect.arrayContaining(expected));
      expect(hits.filter((id) => !gold.includes(id) && !optional.includes(id))).toEqual([]);
    }
    expect(needed).toBe(9);
  },
);

it('只有原文摘录且两轮同意首选时仍允许有效精排调整次选', async () => {
  const { LocalReranker } = await import('../services/local-reranker');
  const chapters = ['初见', '宣判', '日常'].map((title, i) => ({
    ...translationChapter('s' + i, 'p' + i),
    title,
  }));
  await chapterTranslationFixture(chapters);
  vi.spyOn(EmbeddingService, 'isReady').mockReturnValue(true);
  vi.spyOn(EmbeddingService, 'embed').mockResolvedValue(queryVector);
  vi.spyOn(EmbeddingService, 'embedBatch').mockImplementation((texts) =>
    Promise.resolve(texts.map(() => queryVector)),
  );
  for (const ch of chapters) await ChapterEmbeddingService.embedChapter(ch.id);
  vi.spyOn(LocalReranker, 'enabled', 'get').mockReturnValue(true);
  const rank = vi.spyOn(LocalReranker, 'predict').mockResolvedValue([4, -4, 2]);
  const hits = await ChapterEmbeddingService.queryChapters('fixture-book', '御前断罪', 3);
  expect(hits.map((m) => m.chapter_id)).toEqual(['s0', 's2', 's1']);
  expect(rank.mock.calls[0]![1][0]?.match(/source p0/g)).toHaveLength(1);
  rank.mockResolvedValue([0.5, -4.2, -1.3]);
  const weak = await ChapterEmbeddingService.queryChapters('fixture-book', '御前断罪', 3);
  expect(weak.map((m) => m.chapter_id)).toEqual(['s0', 's1', 's2']);
});

it('巨龙吞人精排收到标题、关联梗概和最高分原文，双语预览另行生成', async () => {
  const { LocalReranker } = await import('../services/local-reranker');
  const prologue = translationChapter('prologue', 'opening');
  prologue.title = '序章';
  prologue.content![0]!.text = '雨の中で橋を渡った。'.repeat(18) + '古い石碑を発見した。';
  const source = '巨大な竜が青年を丸ごと呑み込んだ。';
  const translation = 'The dragon swallowed him whole.';
  prologue.content!.push({
    id: 'scene',
    text: source,
    selectedTranslationId: '',
    translations: [{ id: 'en', language: 'en-US', translation, aiModelId: '' }],
    selectedTranslations: {
      'en-US': { value: 'en', revision: { counter: 1, actorId: 'a' }, updatedAt: 0 },
    },
  });
  const otherChapter = translationChapter('57', 'ring');
  otherChapter.title = '贈り物';
  otherChapter.content![0]!.text = '少女の喉が蠕動した。指輪を僕の掌に載せた。';
  await chapterTranslationFixture([prologue, otherChapter]);
  vi.spyOn(EmbeddingService, 'isReady').mockReturnValue(true);
  vi.spyOn(EmbeddingService, 'embed').mockResolvedValue(queryVector);
  vi.spyOn(EmbeddingService, 'embedBatch').mockImplementation((texts) =>
    Promise.resolve(texts.map((t) => (t.includes('橋') ? other : queryVector))),
  );
  for (const chapter of [prologue, otherChapter])
    await ChapterEmbeddingService.embedChapter(chapter.id);
  const summary = '谷底に落ちた青年と竜の遭遇。';
  const db = await getDB();
  await db.put('memories', {
    id: 'linked',
    bookId: 'fixture-book',
    content: '@chapter prologue',
    summary,
    createdAt: 1,
    lastAccessedAt: 1,
    embeddingModel: MEMORY_EMBEDDING_VERSION,
    embeddings: [[1, 0]],
  });
  vi.spyOn(LocalReranker, 'enabled', 'get').mockReturnValue(true);
  const predict = vi.spyOn(LocalReranker, 'predict').mockResolvedValue([0, 0]);
  const hits = await ChapterEmbeddingService.queryChapters('fixture-book', '巨龙吞人');
  const passage = predict.mock.calls[0]?.[1].find((t) => t.startsWith('序章'));
  expect(passage).toContain(summary);
  expect(passage).toContain(source);
  expect(passage).not.toContain(translation);
  expect(hits.find((h) => h.chapter_id === 'prologue')?.preview).toContain(translation);

  await ChapterEmbeddingService.queryChapters('fixture-book', '巨龙吞人', 5, undefined, {
    subqueries: ['初めて橋を渡った場面'],
  });
  const rewritten = predict.mock.calls[1]?.[1].find((text) => text.startsWith('序章'));
  expect(rewritten).toContain('橋を渡った');
  expect(rewritten).toContain(source);
  expect(rewritten).not.toContain(translation);
  await ChapterEmbeddingService.queryChapters('fixture-book', '巨龙吞人', 5, undefined, {
    subqueries: ['竜が青年を呑み込む'],
  });
  expect(predict.mock.calls[2]?.[1].find((text) => text.startsWith('序章'))).toBe(passage);
  // 改写向量仍偏向吞咽片段，另一段独有的连续原文能定位到更早的场景。
  await ChapterEmbeddingService.queryChapters('fixture-book', '巨龙吞人', 5, undefined, {
    subqueries: ['雨の中で初めて出会う'],
  });
  const anchored = predict.mock.calls[3]?.[1].find((text) => text.startsWith('序章'));
  expect(anchored).toContain('雨の中で');
  expect(anchored).toContain(source);
  await ChapterEmbeddingService.queryChapters('fixture-book', '巨龙吞人', 5, undefined, {
    subqueries: ['古い石碑の発見'],
  });
  expect(predict.mock.calls[4]?.[1].find((text) => text.startsWith('序章'))).toContain('古い石碑');
  await ChapterEmbeddingService.queryChapters('fixture-book', '古い石碑在哪里', 5, undefined, {
    subqueries: ['雨の中で古い石碑の発見'],
  });
  expect(predict.mock.calls[5]?.[1].find((text) => text.startsWith('序章'))).toContain('古い石碑');
});
