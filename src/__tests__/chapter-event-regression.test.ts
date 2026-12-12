import './setup';
import { expect, it } from 'vitest';
import { compareEvent, eventProbes, eventScenes } from '../../scripts/embedding-eval/event-probes';
import { createChapterDiagnostics } from '../services/chapter-embedding-service';

const result = (ids: string[], applied = false) => ({
  ids,
  ms: 1,
  diagnostics: {
    ...createChapterDiagnostics(),
    rerankerExecuted: applied,
    rerankerApplied: applied,
    fallbackReason: applied ? null : ('disabled' as const),
  },
});

it('巨龙吞人以序章为目标，单独报告第 57 话反超和目标掉出前 20', () => {
  const probe = eventProbes.find((p) => p.query === '巨龙吞人')!;
  expect(probe.target).toBe('prologue');
  const before = result(['prologue', '57']);
  const swap = compareEvent(probe, before, result(['57', 'prologue'], true));
  expect(swap.lostFirst).toBe(true);
  expect(swap.before.ranks).toMatchObject({ prologue: 1, '57': 2 });
  expect(swap.after.ranks).toMatchObject({ prologue: 2, '57': 1 });
  expect(swap.after.top1).toBe(false);
  const missing = compareEvent(probe, before, result(['57'], true));
  expect(missing.after.ranks.prologue).toBeNull();
  expect(missing.lostFirst).toBe(true);
});

it('保留短题，另用包含保护者和目击者的长句取前五', () => {
  const long = eventProbes.find((p) => p.query.includes('分身') && p.query.includes('巨龙'))!;
  expect(long.limit).toBe(5);
  expect(long.target).toBe('prologue');
  expect(long.watch).toContain('57');
  expect(long.query).toContain('少女');
  expect(long.query).toContain('保护');
});

it('放逐审判记录实际回退状态，分身一题不预设答案', () => {
  const trial = eventProbes.find((p) => p.query === '被指控有罪、放逐审判')!;
  const base = result(['33']);
  const fallback = compareEvent(trial, base, {
    ...base,
    diagnostics: { ...base.diagnostics, rerankerExecuted: true, fallbackReason: 'weak_evidence' },
  });
  expect(fallback.after.top1).toBe(true);
  expect(fallback.lostFirst).toBe(false);
  expect(fallback.after.diagnostics).toMatchObject({
    rerankerApplied: false,
    fallbackReason: 'weak_evidence',
  });
  const generic = eventProbes.find((p) => p.query === '分身被怪物一口吞下')!;
  const observation = compareEvent(generic, result(['22', '18']), result(['28'], true));
  expect(observation.after.top1).toBeNull();
  expect(observation.lostFirst).toBeNull();
  for (const probe of eventProbes) {
    for (const id of probe.watch) expect(eventScenes.some(([key]) => key === id)).toBe(true);
  }
});

it('固定对照只改变上下文，逐对比较原始模型输出并保留平分', async () => {
  const { measureDragonPair } = await import('../../scripts/embedding-eval/event-probes');
  const pair = await measureDragonPair((query, passages) => {
    expect(query).toBe('巨龙吞人');
    const [a, b, ax, bx, ay, by] = passages;
    expect(a).toContain('呑み込んでいた');
    expect(a).not.toContain('竜');
    expect(b).toContain('喉');
    expect(ax).toContain(a);
    expect(ax).toContain('巨大な竜');
    expect(bx).toContain(b);
    expect(bx).toContain('指輪');
    expect(ay).toContain('序章');
    expect(ay).toContain(a);
    expect(by).toContain('隠し場所');
    expect(by).toContain(b);
    return Promise.resolve([-2, -1, 3, -2, 0, 0]);
  });
  expect(pair.map((p) => p.winner)).toEqual(['57', 'prologue', 'tie']);
  await expect(measureDragonPair(() => Promise.resolve(null))).rejects.toThrow();
  await expect(measureDragonPair(() => Promise.resolve([1]))).rejects.toThrow();
});

it('同一目标章按正反两次查询各自的名次计分，区分缺席、无证据、误判和方向正确', async () => {
  const { directionVerdict } = await import('../../scripts/embedding-eval/event-probes');
  const sample = {
    ids: ['other', 'goal'],
    diagnostics: {
      ...createChapterDiagnostics(),
      ranks: [
        { initialRank: 1, rerankRank: 1, direction: 'unclear' as const },
        { initialRank: 2, rerankRank: 2, direction: 'reverse' as const },
      ],
    },
  };
  expect(directionVerdict(sample, 'goal', 'reverse')).toEqual({ rank: 2, verdict: 'correct' });
  expect(directionVerdict(sample, 'goal', 'forward').verdict).toBe('wrong');
  expect(directionVerdict(sample, 'other', 'reverse').verdict).toBe('unclear');
  expect(directionVerdict(sample, 'missing', 'forward')).toEqual({
    rank: null,
    verdict: 'missing',
  });
});

it('八针包含双语标题、宣判、竞价、放逐、保护、起源及水晶球，四档不改变题集', async () => {
  const { fusionProbes, weightCaps } = await import('../../scripts/embedding-eval/event-probes');
  expect(weightCaps).toEqual([0.38, 0.45, 0.5, 0.55]);
  expect(fusionProbes.map((p) => p.gold)).toEqual([
    ['37'],
    ['65'],
    ['108'],
    ['66', '68'],
    ['33'],
    ['prologue'],
    ['3'],
    ['57', '58'],
  ]);
  expect(fusionProbes.find((p) => p.gold.includes('3'))?.subqueries).toHaveLength(1);
});
