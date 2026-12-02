import { describe, expect, it } from 'vitest';
import type { CharacterSetting, Terminology } from 'src/models/novel';
import {
  clipDescription,
  fitChunkToByteBudget,
  resolveDescriptionLimit,
  resolveEntityDescriptionLimit,
  type ChunkContextTightening,
} from 'src/services/agent-base/chunk/chunk-budget';

/**
 * 翻译块按整个响应的字节预算收口：先放上下文、剩下的装段落，放不下时先裁段落，
 * 上下文占了一大半时再按体积从大到小收紧上下文。调用方只给预算数字、把一块组装成自己的
 * 响应并量出体积；先裁什么、什么不能裁都在基底。
 */

interface FakeParagraph {
  id: string;
  text: string;
  bytes: number;
}

interface FakeResponse {
  count: number;
  tightening: ChunkContextTightening;
}

const LONG = 'これは十分に長い一文である。';

function paragraphs(count: number, bytes: number): FakeParagraph[] {
  return Array.from({ length: count }, (_, i) => ({ id: `p${i}`, text: LONG, bytes }));
}

/** 段落数组序列化后的字节数：方括号 2 字节，各段之间一个逗号 */
const arrayBytes = (items: readonly FakeParagraph[]) =>
  2 + items.reduce((sum, item) => sum + item.bytes, 0) + Math.max(0, items.length - 1);

interface ContextParts {
  previousTail: number;
  contextBefore: number;
  memories: number;
  descriptions: number;
}

function fit(options: {
  quota: FakeParagraph[];
  upper?: FakeParagraph[];
  reachesEnd?: boolean;
  byteBudget: number;
  /** 段落之外的字节数 */
  contextBytes?: (count: number, tightening: ChunkContextTightening) => number;
  parts?: (tightening: ChunkContextTightening) => ContextParts;
  context?: Partial<{
    previousTail: number;
    contextBefore: number;
    memories: number;
    descriptionsIncluded: boolean;
    descriptionBudget: number;
  }>;
}) {
  const upper = options.upper ?? options.quota;
  const partsOf = options.parts ?? (() => noParts);
  const contextBytes =
    options.contextBytes ??
    ((_count: number, tightening: ChunkContextTightening) => {
      const parts = partsOf(tightening);
      return 100 + parts.previousTail + parts.contextBefore + parts.memories + parts.descriptions;
    });
  return fitChunkToByteBudget<FakeParagraph, FakeResponse>({
    quota: options.quota,
    upper,
    reachesEnd: options.reachesEnd ?? false,
    byteBudget: options.byteBudget,
    context: {
      previousTail: 0,
      contextBefore: 0,
      memories: 0,
      descriptionsIncluded: true,
      descriptionBudget: 600,
      ...options.context,
    },
    assemble: (selected, tightening) => ({ count: selected.length, tightening: { ...tightening } }),
    measure: (response) => {
      const body = arrayBytes(upper.slice(0, response.count));
      return { total: contextBytes(response.count, response.tightening) + body, paragraphs: body };
    },
    measureContext: (response) => partsOf(response.tightening),
    measureParagraph: (paragraph) => paragraph.bytes,
  });
}

const noParts: ContextParts = { previousTail: 0, contextBefore: 0, memories: 0, descriptions: 0 };
const untouched: ChunkContextTightening = {
  tailDropped: 0,
  contextBeforeDropped: 0,
  memoriesDropped: 0,
  descriptionBudget: 600,
};

describe('基底 · 翻译块按字节预算收口', () => {
  // 上下文固定 500 字节、每段 100 字节时，n 段的响应是 501 + 101n 字节
  const fixedContext = () => 500;

  it('整块放得下时原样给出，不收紧上下文', () => {
    const result = fit({ quota: paragraphs(5, 100), byteBudget: 2000, contextBytes: fixedContext });
    expect(result.paragraphCount).toBe(5);
    expect(result.response.count).toBe(5);
    expect(result.tightening).toEqual(untouched);
  });

  it('并入章末零头的一块可以超出预算 5%', () => {
    const upper = paragraphs(5, 100);
    const result = fit({
      quota: upper.slice(0, 4),
      upper,
      byteBudget: 960,
      contextBytes: fixedContext,
    });
    // 5 段 1006 字节：超过 960，但不到 960 × 1.05
    expect(result.paragraphCount).toBe(5);
  });

  it('没有并入零头的一块不能超出预算', () => {
    const result = fit({ quota: paragraphs(5, 100), byteBudget: 960, contextBytes: fixedContext });
    expect(result.paragraphCount).toBe(4);
  });

  it('并入零头后超出 5% 以上：不并入，按预算裁短', () => {
    const upper = paragraphs(5, 100);
    const result = fit({
      quota: upper.slice(0, 4),
      upper,
      byteBudget: 950,
      contextBytes: fixedContext,
    });
    expect(result.paragraphCount).toBe(4);
  });

  it('裁短后这一章只剩几段零头、整块不超出预算 12%：一次给完', () => {
    const upper = paragraphs(5, 100);
    const result = fit({
      quota: upper.slice(0, 4),
      upper,
      reachesEnd: true,
      byteBudget: 950,
      contextBytes: fixedContext,
    });
    expect(result.paragraphCount).toBe(5);
  });

  it('只剩零头但整块超出预算 12% 以上：仍然裁短', () => {
    const upper = paragraphs(5, 100);
    const result = fit({
      quota: upper.slice(0, 4),
      upper,
      reachesEnd: true,
      byteBudget: 890,
      contextBytes: fixedContext,
    });
    expect(result.paragraphCount).toBe(3);
  });

  it('剩下的不只是零头（按名额折算超过 8 段）时不放宽', () => {
    // 每段 10 字节时 n 段是 501 + 11n 字节：45 段 996 字节不到 900 × 1.12，但裁短后还剩 9 段
    const result = fit({
      quota: paragraphs(45, 10),
      reachesEnd: true,
      byteBudget: 900,
      contextBytes: fixedContext,
    });
    expect(result.paragraphCount).toBe(36);
    // 少一段、只剩 8 段零头时一次给完
    expect(
      fit({
        quota: paragraphs(44, 10),
        reachesEnd: true,
        byteBudget: 900,
        contextBytes: fixedContext,
      }).paragraphCount,
    ).toBe(44);
  });

  it('上下文自己就超出预算时也至少给一段', () => {
    const result = fit({ quota: paragraphs(3, 100), byteBudget: 1000, contextBytes: () => 5000 });
    expect(result.paragraphCount).toBe(1);
  });

  it('上下文随段落变少而变小时，按实际体积多装几段', () => {
    // 每段带出一个角色（80 字节）：按整块的上下文保守地装只放得下 1 段，实际放得下 6 段
    const result = fit({
      quota: paragraphs(10, 50),
      byteBudget: 1000,
      contextBytes: (count) => 100 + 80 * count,
    });
    expect(result.paragraphCount).toBe(6);
  });
});

describe('基底 · 上下文占了预算的一大半时收紧上下文', () => {
  const parts = (tightening: ChunkContextTightening): ContextParts => ({
    previousTail: 320 * (3 - tightening.tailDropped),
    contextBefore: 100 * (3 - tightening.contextBeforeDropped),
    memories: 210 * (4 - tightening.memoriesDropped),
    descriptions: tightening.descriptionBudget,
  });
  const context = { previousTail: 3, contextBefore: 3, memories: 4 };

  it('每一步收紧体积最大的那一部分，降到预算的 55% 以内为止，然后重新装段落', () => {
    const result = fit({ quota: paragraphs(20, 100), byteBudget: 3000, parts, context });
    // 2800 → 上一章末尾 → 记忆 → 上一章末尾 → 记忆 → 说明减半 → 1440（上限 1650）
    expect(result.tightening).toEqual({
      tailDropped: 2,
      contextBeforeDropped: 0,
      memoriesDropped: 2,
      descriptionBudget: 300,
    });
    // 收紧前只装得下 1 段，收紧后 1441 + 101n ≤ 3000
    expect(result.paragraphCount).toBe(15);
    expect(result.response.tightening).toEqual(result.tightening);
  });

  it('上一章末尾与前文衔接各至少留一段，记忆至少留两条，说明的额度最少降到 150', () => {
    const result = fit({ quota: paragraphs(20, 100), byteBudget: 1000, parts, context });
    expect(result.tightening).toEqual({
      tailDropped: 2,
      contextBeforeDropped: 2,
      memoriesDropped: 2,
      descriptionBudget: 150,
    });
  });

  it('不带说明时说明的额度不动', () => {
    const result = fit({
      quota: paragraphs(20, 100),
      byteBudget: 1000,
      parts: (tightening) => ({ ...parts(tightening), descriptions: 0 }),
      context: { ...context, descriptionsIncluded: false },
    });
    expect(result.tightening.descriptionBudget).toBe(600);
    expect(result.tightening.tailDropped).toBe(2);
  });

  it('这一块没有被裁短时不收紧，哪怕上下文占了一大半', () => {
    const result = fit({ quota: paragraphs(2, 100), byteBudget: 4000, parts, context });
    expect(result.paragraphCount).toBe(2);
    expect(result.tightening).toEqual(untouched);
  });

  it('上下文没有可以收紧的部分时保持原样', () => {
    const result = fit({ quota: paragraphs(20, 100), byteBudget: 1000, contextBytes: () => 900 });
    expect(result.tightening).toEqual(untouched);
    expect(result.paragraphCount).toBe(1);
  });
});

describe('基底 · 说明的截短长度', () => {
  const limits = { budget: 600, max: 150, min: 40 };
  const long = (length: number) => '字'.repeat(length);

  it('都放得下时用每条的上限', () => {
    expect(resolveDescriptionLimit([long(10), long(20)], limits)).toBe(150);
    expect(resolveDescriptionLimit([], limits)).toBe(150);
  });

  it('短说明照常带全，剩下的额度由长说明平分', () => {
    // 两条短的用掉 20，剩 580 给四条长的：每条 145
    expect(
      resolveDescriptionLimit(
        [long(10), long(10), long(999), long(999), long(999), long(999)],
        limits,
      ),
    ).toBe(145);
  });

  it('条目再多每条也至少留下限那么多字', () => {
    expect(
      resolveDescriptionLimit(
        Array.from({ length: 30 }, () => long(999)),
        limits,
      ),
    ).toBe(40);
  });

  it('额度变小时截短长度随之收紧', () => {
    expect(
      resolveDescriptionLimit(
        Array.from({ length: 4 }, () => long(999)),
        {
          ...limits,
          budget: 300,
        },
      ),
    ).toBe(75);
  });

  it('只靠共用写法带出的角色不占说明的额度', () => {
    const term = { id: 't1', name: '術語', description: long(999) } as Terminology;
    const certain = { id: 'c1', name: '太郎', description: long(999) } as CharacterSetting;
    const shared = { id: 'c2', name: '次郎', description: long(999) } as CharacterSetting;
    const base = { terms: [term], characters: [certain, shared] };
    expect(resolveEntityDescriptionLimit({ ...base, sharedNameOnly: new Map() }, limits)).toBe(150);
    expect(
      resolveEntityDescriptionLimit(
        { ...base, sharedNameOnly: new Map() },
        { ...limits, budget: 300 },
      ),
    ).toBe(100);
    expect(
      resolveEntityDescriptionLimit(
        { ...base, sharedNameOnly: new Map([['c2', ['山田']]]) },
        { ...limits, budget: 300 },
      ),
    ).toBe(150);
  });

  it('没有说明的条目按空说明算', () => {
    const term = { id: 't1', name: '術語' } as Terminology;
    expect(
      resolveEntityDescriptionLimit(
        { terms: [term], characters: [], sharedNameOnly: new Map() },
        limits,
      ),
    ).toBe(150);
  });

  it('截短按字数（码点）算，不切断代理对；没超出时原样', () => {
    expect(clipDescription('短い説明', 10)).toEqual({ text: '短い説明', truncated: false });
    expect(clipDescription('あいうえお', 3)).toEqual({ text: 'あいう', truncated: true });
    expect(clipDescription('😀😀😀', 2)).toEqual({ text: '😀😀', truncated: true });
    expect(clipDescription('😀😀', 2)).toEqual({ text: '😀😀', truncated: false });
  });
});
