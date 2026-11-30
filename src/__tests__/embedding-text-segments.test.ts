import { describe, expect, it } from 'vitest';
import {
  RECALL_QUERY_MAX_CHARS,
  RECALL_QUERY_MAX_SEGMENTS,
  RECALL_QUERY_MIN_CHARS,
  RECALL_QUERY_STRIDE_CHARS,
  splitTextForEmbedding,
  splitTextForRecallQuery,
} from 'src/utils/embedding-text-segments';

const line = (char: string, length: number) => char.repeat(length - 1) + '。';

describe('splitTextForRecallQuery：把正在翻译的原文切成召回记忆用的小段', () => {
  it('短行并入后面的行，凑到一小段：单独一句对白不单独成段', () => {
    const text = [line('あ', 30), line('い', 30), line('う', 120), line('え', 200)].join('\n');
    const segments = splitTextForRecallQuery(text);
    expect(segments[0]).toBe([line('あ', 30), line('い', 30), line('う', 120)].join('\n'));
    for (const segment of segments.slice(0, -1)) {
      expect(segment.length).toBeGreaterThanOrEqual(RECALL_QUERY_MIN_CHARS);
    }
  });

  it('相邻两段重叠：一个短场景不会只落在两段的交界处', () => {
    // 四个 100 字的场景：不重叠地切会得到「一+二」「三+四」，第二、三个场景永远不在同一段的开头
    const scenes = ['あ', 'い', 'う', 'え'].map((char) => line(char, 100));
    const segments = splitTextForRecallQuery(scenes.join('\n'));
    expect(segments).toEqual([
      `${scenes[0]}\n${scenes[1]}`,
      `${scenes[1]}\n${scenes[2]}`,
      `${scenes[2]}\n${scenes[3]}`,
    ]);
  });

  it('每段不超过上限；到达末尾后不再另起只是前一段后半的段', () => {
    const text = [line('あ', 150), line('い', 300), line('う', 50)].join('\n');
    const segments = splitTextForRecallQuery(text);
    expect(segments).toEqual([line('あ', 150), [line('い', 300), line('う', 50)].join('\n')]);
    for (const segment of segments) {
      expect(segment.length).toBeLessThanOrEqual(RECALL_QUERY_MAX_CHARS);
    }
  });

  it('超长的一行按句末标点拆开', () => {
    const sentence = line('あ', 100);
    const segments = splitTextForRecallQuery(sentence.repeat(10));
    expect(segments.length).toBeGreaterThan(1);
    for (const segment of segments) {
      expect(segment.length).toBeLessThanOrEqual(RECALL_QUERY_MAX_CHARS);
      expect(segment.endsWith('。')).toBe(true);
    }
  });

  it('全文的每一行都至少落在一段里', () => {
    const lines = Array.from({ length: 40 }, (_, index) => line(String(index % 10), 20 + index));
    const segments = splitTextForRecallQuery(lines.join('\n'));
    const covered = new Set(segments.flatMap((segment) => segment.split('\n')));
    for (const item of lines) expect(covered.has(item)).toBe(true);
  });

  it('空行与只有空白的行不成段；整段很短时原样返回', () => {
    expect(splitTextForRecallQuery('\n  \n')).toEqual([]);
    expect(splitTextForRecallQuery('')).toEqual([]);
    expect(splitTextForRecallQuery('短い一行。\n\nもう一行。')).toEqual(['短い一行。\nもう一行。']);
  });

  it('段数超过上限时放大每段的长度与间隔，仍然覆盖全文', () => {
    const lines = Array.from({ length: 200 }, (_, index) => line(String(index % 10), 200));
    const segments = splitTextForRecallQuery(lines.join('\n'));
    expect(segments.length).toBeLessThanOrEqual(RECALL_QUERY_MAX_SEGMENTS);
    const covered = segments.join('\n');
    for (const item of new Set(lines)) expect(covered.includes(item)).toBe(true);
    // 段数是按起点的间隔控制的：间隔放大后相邻两段仍然重叠
    expect(RECALL_QUERY_STRIDE_CHARS).toBeLessThan(RECALL_QUERY_MIN_CHARS);
  });
});

describe('splitTextForEmbedding：记忆正文的分段保持不变', () => {
  it('短文本一段；超过目标长度时按段落合并切开', () => {
    expect(splitTextForEmbedding('一段话。')).toEqual(['一段话。']);
    const text = [line('あ', 800), line('い', 800)].join('\n');
    expect(splitTextForEmbedding(text)).toEqual([line('あ', 800), line('い', 800)]);
  });
});
