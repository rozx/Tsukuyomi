import { describe, expect, it } from 'vitest';
import type { Paragraph } from 'src/models/novel';
import { countChapterProgress } from 'src/services/agent-base/chapters/chapter-progress';
import {
  collectChunkCandidates,
  describeChunkContinuation,
  quotaWeight,
  takeChunkWithinLimits,
} from 'src/services/agent-base/chunk/chunk-selection';

/**
 * 翻译块取哪些段落：从游标起的候选、按段数配额与字符预算取出的一块、之后还有没有下一块。
 * 外部 Agent 的 get_translation_chunk 只给出默认值与上限，取法在基底。
 */

function paragraph(id: string, text: string, translation?: string): Paragraph {
  return translation === undefined
    ? { id, text, selectedTranslationId: '', translations: [] }
    : {
        id,
        text,
        selectedTranslationId: `tr-${id}`,
        translations: [{ id: `tr-${id}`, translation, aiModelId: 'm', language: 'zh-CN' }],
      };
}

const LONG = 'これは十分に長い一文である。';
const ids = (paragraphs: readonly Paragraph[]) => paragraphs.map((p) => p.id);

describe('基底 · 翻译块的候选段落', () => {
  const chapter = [
    paragraph('p0', LONG, '已译'),
    paragraph('p1', ''),
    paragraph('p2', LONG),
    paragraph('p3', LONG, '已译'),
    paragraph('p4', LONG),
  ];

  it('untranslated：从游标起只取未译的段落，空段落不取，记下各自在整章里的下标', () => {
    const found = collectChunkCandidates(chapter, 'zh-CN', { mode: 'untranslated', cursor: 0 });
    expect(ids(found.candidates)).toEqual(['p2', 'p4']);
    expect([...found.indexById]).toEqual([
      ['p2', 2],
      ['p4', 4],
    ]);
  });

  it('all：从游标起取全部非空段落，已译的也取', () => {
    const found = collectChunkCandidates(chapter, 'zh-CN', { mode: 'all', cursor: 1 });
    expect(ids(found.candidates)).toEqual(['p2', 'p3', 'p4']);
  });

  it('untranslated：游标之后没有未译段、前面还有时回绕到最早的未译段', () => {
    const found = collectChunkCandidates(chapter, 'zh-CN', { mode: 'untranslated', cursor: 5 });
    expect(ids(found.candidates)).toEqual(['p2', 'p4']);
  });

  it('all：游标超出章末时没有候选，不回绕', () => {
    const found = collectChunkCandidates(chapter, 'zh-CN', { mode: 'all', cursor: 5 });
    expect(found.candidates).toEqual([]);
  });

  it('全部译完时 untranslated 没有候选', () => {
    const done = [paragraph('a', LONG, '译'), paragraph('b', '')];
    const found = collectChunkCandidates(done, 'zh-CN', { mode: 'untranslated', cursor: 0 });
    expect(found.candidates).toEqual([]);
  });

  it('已译与否按目标语言判断', () => {
    const found = collectChunkCandidates(chapter, 'en-US', { mode: 'untranslated', cursor: 0 });
    expect(ids(found.candidates)).toEqual(['p0', 'p2', 'p3', 'p4']);
  });

  it('可以传入已经算好的进度', () => {
    const progress = countChapterProgress(chapter, 'zh-CN');
    const found = collectChunkCandidates(
      chapter,
      'zh-CN',
      { mode: 'untranslated', cursor: 9 },
      progress,
    );
    expect(ids(found.candidates)).toEqual(['p2', 'p4']);
  });
});

describe('基底 · 按段数配额与字符预算取一块', () => {
  const longs = (count: number, prefix = 'p') =>
    Array.from({ length: count }, (_, i) => paragraph(`${prefix}${i}`, LONG));

  it('极短段落（去掉空白、标点与符号后不超过 8 个字）按半段计', () => {
    expect(quotaWeight(paragraph('a', '「えっ？」'))).toBe(0.5);
    expect(quotaWeight(paragraph('a', '……'))).toBe(0.5);
    expect(quotaWeight(paragraph('a', '１２３４５６７８'))).toBe(0.5);
    expect(quotaWeight(paragraph('a', '１２３４５６７８９'))).toBe(1);
  });

  it('段数上限先到：取到配额用完为止', () => {
    const { quota, upper } = takeChunkWithinLimits(longs(20), {
      chunkSize: 100000,
      maxParagraphs: 5,
    });
    expect(ids(quota)).toEqual(['p0', 'p1', 'p2', 'p3', 'p4']);
    expect(upper).toEqual(quota);
  });

  it('极短段落只占半个名额，一块能多装', () => {
    const shorts = Array.from({ length: 20 }, (_, i) => paragraph(`s${i}`, 'え？'));
    const { quota } = takeChunkWithinLimits(shorts, { chunkSize: 100000, maxParagraphs: 4 });
    expect(quota).toHaveLength(8);
  });

  it('字符预算先到：一块在预算处结束', () => {
    const { quota } = takeChunkWithinLimits(longs(20), {
      chunkSize: LONG.length * 3,
      maxParagraphs: 60,
    });
    expect(quota).toHaveLength(3);
  });

  it('第一段超出字符预算也会取到', () => {
    const { quota } = takeChunkWithinLimits(longs(3), { chunkSize: 1, maxParagraphs: 60 });
    expect(ids(quota)).toEqual(['p0']);
  });

  it('之后只剩不超过段数上限四分之一的零头、合计不超过字符预算 1.25 倍时并入', () => {
    const { quota, upper } = takeChunkWithinLimits(longs(10), {
      chunkSize: 100000,
      maxParagraphs: 8,
    });
    expect(quota).toHaveLength(8);
    expect(upper).toHaveLength(10);
  });

  it('零头超过段数上限的四分之一时不并入', () => {
    const { quota, upper } = takeChunkWithinLimits(longs(11), {
      chunkSize: 100000,
      maxParagraphs: 8,
    });
    expect(upper).toEqual(quota);
  });

  it('并入后会超过字符预算的 1.25 倍时不并入', () => {
    // 8 段正好用完字符预算，再并入 2 段就是 1.25 倍多一点
    const chunkSize = LONG.length * 8;
    const paragraphs = [...longs(8), paragraph('t0', LONG), paragraph('t1', `${LONG}あ`)];
    const { quota, upper } = takeChunkWithinLimits(paragraphs, { chunkSize, maxParagraphs: 8 });
    expect(quota).toHaveLength(8);
    expect(upper).toEqual(quota);
  });

  it('没有候选时两者都为空', () => {
    expect(takeChunkWithinLimits([], { chunkSize: 100, maxParagraphs: 5 })).toEqual({
      quota: [],
      upper: [],
    });
  });
});

describe('基底 · 这一块之后还有没有下一块', () => {
  const chapter = [
    paragraph('p0', LONG),
    paragraph('p1', LONG),
    paragraph('p2', ''),
    paragraph('p3', LONG, '已译'),
    paragraph('p4', LONG),
  ];
  const progress = countChapterProgress(chapter, 'zh-CN');

  it('untranslated：本块之外还有未译段落才算有下一块，游标是最早的未译段落', () => {
    const selected = [chapter[0]!, chapter[1]!];
    expect(
      describeChunkContinuation(chapter, selected, 'zh-CN', { mode: 'untranslated', progress }),
    ).toEqual({ hasMore: true, nextCursor: 0 });
    expect(
      describeChunkContinuation(chapter, [chapter[0]!, chapter[1]!, chapter[4]!], 'zh-CN', {
        mode: 'untranslated',
        progress,
      }),
    ).toEqual({ hasMore: false, nextCursor: 0 });
  });

  it('all：看本块最后一段之后还有没有非空段落，游标是那一段', () => {
    expect(
      describeChunkContinuation(chapter, [chapter[0]!, chapter[1]!], 'zh-CN', {
        mode: 'all',
        progress,
      }),
    ).toEqual({ hasMore: true, nextCursor: 3 });
    expect(
      describeChunkContinuation(chapter, [chapter[4]!], 'zh-CN', { mode: 'all', progress }),
    ).toEqual({ hasMore: false, nextCursor: null });
  });
});
