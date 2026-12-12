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
async function search(q: string, limit = 5) {
  const report = vi.fn();
  const results = await ChapterEmbeddingService.queryChapters(
    'fixture-book',
    q,
    limit,
    'en-US',
    report,
  );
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
  const hit = await search('瑟莉卡的挣扎与信仰');
  expect(batch.mock.calls[0]?.[0]).toEqual(['瑟莉卡的挣扎', '瑟莉卡的信仰']);
  expect(hit.ids).toEqual(expect.arrayContaining(['c26', 'c27', 'c0']));
  expect(new Set(hit.ids).size).toBe(5);
  expect(hit.diagnostics).toMatchObject({
    subqueryCount: 2,
    candidateCount: 24,
    fallbackReason: 'disabled',
  });
  expect((await search('瑟莉卡的挣扎与信仰', 1)).ids).toHaveLength(1);
  batch.mockRejectedValue(new Error('not ready'));
  expect((await search('瑟莉卡的挣扎与信仰')).ids[0]).toBe('c0');
});
it('只提升与主题共现的习得证据，不为更早章节或再次使用加分', async () => {
  await seed([
    ['旧事', '首次学会治疗。再次使用自爆。', 0.94],
    ['出击', '又一次自爆。', 0.86],
    ['觉醒', '初めて自爆の技を悟った。', 0.75],
  ]);
  const use = await search('使用自爆');
  expect(use.ids[0]).toBe('c0');
  const origin = await search('自爆悟道');
  expect(origin.ids[0]).toBe('c2');
  expect(origin.diagnostics.originMatches).toBe(1);
  expect((await search('首次获得治疗')).ids[0]).toBe('c0');
  expect((await search('首次获得飞行')).diagnostics.originMatches).toBe(0);
});
it('精确标题和章节编号不分解，空库也能诊断', async () => {
  const batch = await seed([['战争与和平', '故事', 0.8]]);
  expect((await search('战争与和平')).results[0]?.score).toBe(1);
  await search('第2章风雨与信仰');
  expect(batch).not.toHaveBeenCalled();
  const empty = vi.fn();
  await ChapterEmbeddingService.queryChapters('empty', '空书', 5, undefined, empty);
  expect(empty).toHaveBeenCalledWith(
    expect.objectContaining({ candidateCount: 0, fallbackReason: 'empty' }),
  );
});

it('只在明确并列时分解，跳过词内部的连接字和多重并列', async () => {
  const { chapterSubqueries } = await import('../services/chapter-search-intents');
  expect(chapterSubqueries('雨夜参与战斗')).toEqual([]);
  expect(chapterSubqueries('长篇故事以及后记')).toEqual(['长篇故事', '后记']);
  expect(chapterSubqueries('骑士的誓言和归宿')).toEqual(['骑士的誓言', '骑士的归宿']);
  expect(chapterSubqueries('セリカの葛藤と信仰')).toEqual(['セリカの葛藤', 'セリカの信仰']);
  expect(chapterSubqueries('誓言与归宿与祈祷')).toEqual([]);
  expect(chapterSubqueries('誓言与誓言')).toEqual([]);
});
it('区分首次使用与获得，排除否定和相邻分句中无关能力', async () => {
  const { chapterOrigin, hasOriginEvidence } = await import('../services/chapter-search-intents');
  const learned = chapterOrigin('主角第一次领悟雷击')!;
  expect(learned.topic).toBe('雷击');
  const has = (text: string) => hasOriginEvidence(learned, ['雷击', '雷撃'], text);
  expect(has('他没有领悟雷击')).toBe(false);
  expect(has('他学会治疗，随后用雷击。')).toBe(false);
  expect(has('初めて雷撃を覚えた。')).toBe(true);
  const use = chapterOrigin('首次使用雷击')!;
  expect(hasOriginEvidence(use, ['雷击'], '他使用雷击')).toBe(false);
  expect(hasOriginEvidence(use, ['雷击'], '他首次使用雷击')).toBe(true);
  const obtained = chapterOrigin('第一次获得月光石')!;
  expect(hasOriginEvidence(obtained, ['月光石'], '他终于拿到了月光石。')).toBe(true);
  expect(chapterOrigin('使用雷击')).toBeUndefined();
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
