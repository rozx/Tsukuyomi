import './setup';
import { describe, expect, it } from 'vitest';
import { getDB } from '../utils/indexed-db';
import { MemoryService } from '../services/memory-service';

function memory(id: string, bookId: string) {
  return { id, bookId, content: id, summary: '', createdAt: 1, lastAccessedAt: 1 };
}

describe('MemoryService.countAllMemories', () => {
  it('空库为 0', async () => {
    expect(await MemoryService.countAllMemories()).toBe(0);
  });

  it('统计所有书籍的 Memory 总数', async () => {
    const db = await getDB();
    await db.put('memories', memory('a', 'b1'));
    await db.put('memories', memory('b', 'b1'));
    await db.put('memories', memory('c', 'b2'));
    expect(await MemoryService.countAllMemories()).toBe(3);
  });
});

describe('MemoryService.countBookMemories', () => {
  it('空库或不存在的书籍返回 0', async () => {
    expect(await MemoryService.countBookMemories('missing')).toBe(0);
    expect(await MemoryService.countBookMemories('')).toBe(0);
  });

  it('仅统计目标书籍的 Memory 数量，并在增删后更新', async () => {
    const db = await getDB();
    await db.put('memories', memory('a', 'b1'));
    await db.put('memories', memory('b', 'b1'));
    await db.put('memories', memory('c', 'b2'));

    expect(await MemoryService.countBookMemories('b1')).toBe(2);
    expect(await MemoryService.countBookMemories('b2')).toBe(1);
    expect(await MemoryService.countBookMemories('b3')).toBe(0);

    await db.delete('memories', 'a');
    expect(await MemoryService.countBookMemories('b1')).toBe(1);
  });
});
