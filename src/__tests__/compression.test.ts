import './setup';
import { describe, expect, it } from 'bun:test';
import { compressString, decompressString } from '../utils/compression';

describe('compressString / decompressString', () => {
  it('空字符串往返不变', async () => {
    expect(await decompressString(await compressString(''))).toBe('');
  });

  it('压缩结果是合法的 base64，中文与表情往返不变', async () => {
    const text = '月詠は小説を翻訳する。🌙\n第二行';
    const compressed = await compressString(text);
    expect(compressed).toMatch(/^[A-Za-z0-9+/]+=*$/);
    expect(await decompressString(compressed)).toBe(text);
  });

  it('压缩后超过一个转换分块（32 KiB）的内容往返不变', async () => {
    // 随机字节压不动：压缩结果约 150 KiB，跨多个分块且各种字节值都会出现
    const random = new Uint8Array(100_000);
    for (let i = 0; i < random.length; i += 65536)
      crypto.getRandomValues(random.subarray(i, Math.min(i + 65536, random.length)));
    const text = Array.from(random, (b) => b.toString(16).padStart(2, '0')).join('');
    const compressed = await compressString(text);
    expect(compressed.length).toBeGreaterThan(0x8000 * 2);
    expect(await decompressString(compressed)).toBe(text);
  });
});
