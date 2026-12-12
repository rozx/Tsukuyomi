import './setup';
import { afterEach, expect, it, vi } from 'vitest';
import { chapterTranslationFixture, translationChapter } from './chapter-translation-fixture';
import { ChapterEmbeddingService } from '../services/chapter-embedding-service';
import { EmbeddingService } from '../services/embedding-service';
import { LocalReranker } from '../services/local-reranker';

afterEach(() => vi.restoreAllMocks());
const vector = (n: number) => [n, Math.sqrt(1 - n * n)];

async function seed(rows: [string, string, number][]) {
  const data = [
    ...rows,
    ...Array.from({ length: rows.length + 2 }, (_, i): [string, string, number] => [
      '旁支' + i,
      '背景',
      0.03,
    ]),
  ];
  const chapters = data.map(([title], i) => ({ ...translationChapter('c' + i, 'p' + i), title }));
  await chapterTranslationFixture(chapters);
  vi.spyOn(EmbeddingService, 'isReady').mockReturnValue(true);
  vi.spyOn(EmbeddingService, 'embed').mockResolvedValue(new Float32Array([1, 0]));
  const batch = vi
    .spyOn(EmbeddingService, 'embedBatch')
    .mockImplementation((texts) => Promise.resolve(texts.map(() => new Float32Array([0, 1]))));
  for (const [i, [title, summary, n]] of data.entries()) {
    await ChapterEmbeddingService.writeChunksForChapter('c' + i, 'fixture-book', [
      {
        kind: 'title',
        chunkIndex: 0,
        vector: vector(n),
        textSnippet: title,
        overview: { summary, summaryVector: vector(0.02) },
      },
    ]);
  }
  return batch;
}
async function search(q: string, limit = 5, subqueries?: string[], rerank?: boolean) {
  const report = vi.fn();
  const results = await ChapterEmbeddingService.queryChapters('fixture-book', q, limit, 'en-US', {
    report,
    subqueries,
    ...(rerank === undefined ? {} : { rerank }),
  });
  expect(report).toHaveBeenCalledTimes(1);
  return { ids: results.map((x) => x.chapter_id), diagnostics: report.mock.calls[0]![0], results };
}

it('保留首选时也采用次选调整，诊断按查询隔离且不包含原文', async () => {
  await seed(Array.from({ length: 5 }, (_, i) => ['候选' + i, '摘录' + i, 0.92 - i * 0.04]));
  vi.spyOn(LocalReranker, 'enabled', 'get').mockReturnValue(true);
  const predict = vi.spyOn(LocalReranker, 'predict').mockResolvedValue([5, 0, -1, 4, -2]);
  const [hit, exact] = await Promise.all([search('自爆悟道'), search('候选3')]);
  expect(hit.ids.slice(0, 2)).toEqual(['c0', 'c3']);
  expect(hit.diagnostics).toMatchObject({
    rerankerCandidates: 5,
    rerankerExecuted: true,
    rerankerApplied: true,
    fallbackReason: null,
  });
  expect(JSON.stringify(hit.diagnostics)).not.toMatch(/摘录|候选|自爆/);
  expect(exact.diagnostics).toMatchObject({
    fallbackReason: 'exact_title',
    rerankerExecuted: false,
  });
  expect(predict).toHaveBeenCalledTimes(1);
  predict.mockResolvedValue([1, 1, 1, 1, 1]);
  const weak = await search('无明显分差');
  expect(weak.ids[1]).toBe('c1');
  expect(weak.diagnostics).toMatchObject({
    rerankerExecuted: true,
    rerankerApplied: false,
    fallbackReason: 'weak_evidence',
  });
  expect((await search('第3章')).diagnostics.fallbackReason).toBe('identifier');
});
it('并列召回保留整句，用共享主语找回原排名 24 之外的两章，限定条数并去重', async () => {
  const rows: [string, string, number][] = Array.from({ length: 26 }, (_, i) => [
    '背景' + i,
    '插曲',
    0.95 - i * 0.01,
  ]);
  rows.push(['瑟莉卡的挣扎', '葛藤', 0.02], ['瑟莉卡的信仰', '祈祷', 0.01]);
  const batch = await seed(rows);
  const parts = ['瑟莉卡的挣扎', '瑟莉卡的信仰'];
  const hit = await search('瑟莉卡的挣扎与信仰', 5, parts);
  expect(batch.mock.calls[0]?.[0]).toEqual(['瑟莉卡的挣扎', '瑟莉卡的信仰']);
  expect(hit.ids).toEqual(expect.arrayContaining(['c26', 'c27', 'c0']));
  expect(new Set(hit.ids).size).toBe(5);
  expect(hit.diagnostics).toMatchObject({
    subqueryCount: 2,
    candidateCount: 24,
    fallbackReason: 'disabled',
  });
  expect((await search('瑟莉卡的挣扎与信仰', 1, parts)).ids).toHaveLength(1);
  batch.mockRejectedValue(new Error('not ready'));
  expect((await search('瑟莉卡的挣扎与信仰', 5, parts)).ids[0]).toBe('c0');
});
it('原题和 Agent 的事件改写按章节融合，不依赖书籍语言', async () => {
  const batch = await seed([
    ['El combate', 'Un hechizo conocido', 0.94],
    ['El primer hechizo', 'La lección', 0.8],
  ]);
  const query = 'When did she first learn the spell?';
  expect((await search(query)).ids[0]).toBe('c0');
  const result = await search(query, 5, ['El primer hechizo']);
  expect(batch.mock.calls[0]?.[0]).toEqual(['El primer hechizo']);
  expect(result.ids[0]).toBe('c1');
  expect(result.diagnostics.subqueryCount).toBe(1);
  batch.mockRejectedValueOnce(new Error('unavailable'));
  expect((await search(query, 5, ['El primer hechizo'])).ids[0]).toBe('c0');
});

it('词面共现不会给否定句或后续使用附加固定起源分', async () => {
  const batch = await seed([
    ['训练', '第一次学会雷击', 0.96],
    ['练习', '他没学会雷击', 0.03],
    ['失败', '他未学会雷击', 0.03],
    ['往事', '雷击を覚えたことがない', 0.03],
    ['戦い', '雷撃を覚えたことがない', 0.03],
    ['Later', 'She never learned lightning', 0.03],
  ]);
  for (const q of ['学会雷击', '学会雷撃', 'learn lightning']) {
    const hits = await ChapterEmbeddingService.queryChapters('fixture-book', q, 5, 'en-US');
    expect(hits.filter((x) => x.score >= 0.7).map((x) => x.chapter_id)).toEqual(['c0']);
  }
  expect(batch).not.toHaveBeenCalled();
});

it('精确标题和章节编号不分解，空库也能诊断', async () => {
  const batch = await seed([['战争与和平', '故事', 0.8]]);
  expect((await search('战争与和平', 5, ['战争', '和平'])).results[0]?.score).toBe(1);
  await search('第2章风雨与信仰', 5, ['风雨', '信仰']);
  expect(batch).not.toHaveBeenCalled();
  const empty = vi.fn();
  await ChapterEmbeddingService.queryChapters('empty', '空书', 5, undefined, { report: empty });
  expect(empty).toHaveBeenCalledWith(
    expect.objectContaining({ candidateCount: 0, fallbackReason: 'empty' }),
  );
});

it('只采用 Agent 提供的前两个有效子查询，原题本身不触发分词', async () => {
  const batch = await seed([['a', 'b', 0.92]]);
  const q = '誓言与归宿';
  await search(q);
  await search(q, 5, [' ', q, 'x'.repeat(4000)]);
  expect(batch).not.toHaveBeenCalled();
  await search(q, 5, [' обещание ', 'обещание', 'عودة', 'oath']);
  expect(batch).toHaveBeenCalledExactlyOnceWith(['обещание', 'عودة'], 'query');
});

it('整句缺少证据时只允许命中真实标题的子查询', async () => {
  const batch = await seed([['La tempête', 'Un vent violent', 0.02]]);
  const result = await search('数据库事务隔离', 5, ['deadlock', 'concurrency']);
  expect(result.ids).toEqual([]);
  expect(batch).not.toHaveBeenCalled();
  const title = await search('暴风雨开始', 5, ['La tempête', 'orage']);
  expect(batch).toHaveBeenCalledExactlyOnceWith(['La tempête'], 'query');
  expect(title.ids[0]).toBe('c0');
});

it('区分模型未就绪、失败、无效数据和候选不足', async () => {
  await seed([
    ['甲', '早晨', 0.92],
    ['乙', '傍晚', 0.82],
  ]);
  vi.spyOn(LocalReranker, 'enabled', 'get').mockReturnValue(true);
  const predict = vi.spyOn(LocalReranker, 'predict').mockResolvedValue(null);
  expect((await search('时间')).diagnostics.fallbackReason).toBe('not_ready');
  predict.mockRejectedValueOnce(new Error('inference'));
  expect((await search('时间')).diagnostics.fallbackReason).toBe('inference_failed');
  predict.mockResolvedValueOnce([1]);
  expect((await search('时间')).diagnostics.fallbackReason).toBe('invalid_scores');
  vi.spyOn(LocalReranker, 'busy', 'get').mockReturnValue(true);
  expect((await search('时间')).diagnostics.fallbackReason).toBe('busy');
});
it('仅有一个合格候选时不运行模型', async () => {
  await seed([['晴空', '早晨', 0.92]]);
  vi.spyOn(LocalReranker, 'enabled', 'get').mockReturnValue(true);
  const predict = vi.spyOn(LocalReranker, 'predict');
  expect((await search('时间')).diagnostics.fallbackReason).toBe('insufficient_candidates');
  expect(predict).not.toHaveBeenCalled();
});

it('单次关闭仅跳过交叉编码器，保留子查询和上限，不影响同题并发检索', async () => {
  await seed([
    ['序章', '谷底', 0.94],
    ['首饰', '礼物', 0.85],
  ]);
  vi.spyOn(LocalReranker, 'enabled', 'get').mockReturnValue(true);
  const predict = vi.spyOn(LocalReranker, 'predict').mockResolvedValue([-3, 3]);
  const preference = vi.spyOn(LocalReranker, 'setEnabled');
  const [off, normal] = await Promise.all([
    search('巨龙吞人', 1, undefined, false),
    search('巨龙吞人', 1),
  ]);
  expect(off.ids).toEqual(['c0']);
  expect(off.diagnostics).toMatchObject({
    fallbackReason: 'disabled_by_request',
    rerankerCandidates: 0,
    rerankerExecuted: false,
    rerankerApplied: false,
  });
  expect(normal.ids).toEqual(['c1']);
  expect(normal.diagnostics.rerankerApplied).toBe(true);
  expect((await search('找出事件', 1, ['序章', '首饰'], false)).diagnostics.subqueryCount).toBe(2);
  expect((await search('序章', 1, undefined, false)).diagnostics.fallbackReason).toBe(
    'exact_title',
  );
  expect((await search('第57章', 1, undefined, false)).diagnostics.fallbackReason).toBe(
    'identifier',
  );
  expect(predict).toHaveBeenCalledTimes(1);
  expect(preference).not.toHaveBeenCalled();
});

it('显式 true 也不能绕过本机关闭的重排设置', async () => {
  await seed([
    ['昼', '上午', 0.94],
    ['夜', '晚上', 0.85],
  ]);
  vi.spyOn(LocalReranker, 'enabled', 'get').mockReturnValue(false);
  const predict = vi.spyOn(LocalReranker, 'predict');
  expect((await search('时间', 5, undefined, true)).diagnostics.fallbackReason).toBe('disabled');
  expect(predict).not.toHaveBeenCalled();
});
