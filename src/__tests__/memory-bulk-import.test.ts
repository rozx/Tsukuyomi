import './setup';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';

import { getDB } from '../utils/indexed-db';
import { MemoryService } from '../services/memory-service';
import { EmbeddingQueue } from '../services/embedding-queue';
import { addMemoryChangeListener, memoryCache, bookMemoryCache } from '../services/memory-cache';
import { SyncDataService } from '../services/sync-data-service';
import { useBooksStore } from '../stores/books';
import { useSettingsStore } from '../stores/settings';
import type { Novel } from '../models/novel';

async function revision(bookId: string) {
  return (await (await getDB()).get('book-revisions', bookId))?.revision ?? 0;
}

function input(bookId: string, id: string, at = 100) {
  return {
    bookId,
    id,
    content: `内容 ${id}`,
    summary: `摘要 ${id}`,
    timestamps: { createdAt: at, lastAccessedAt: at + 50, updatedAt: at + 10 },
  };
}

let enqueue: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  memoryCache.clear();
  bookMemoryCache.clear();
  enqueue = vi.spyOn(EmbeddingQueue, 'enqueue').mockImplementation(() => undefined);
});
afterEach(() => vi.restoreAllMocks());

describe('MemoryService.createMemoriesWithIds：一批记忆一次写入', () => {
  it('保留 ID 与时间，每本书的序号只推进一次', async () => {
    await MemoryService.createMemoriesWithIds([
      input('b', 'm1', 100),
      input('b', 'm2', 200),
      input('b', 'm3', 300),
      input('other', 'm4', 400),
    ]);

    const db = await getDB();
    expect(await db.get('memories', 'm2')).toEqual({
      id: 'm2',
      bookId: 'b',
      content: '内容 m2',
      summary: '摘要 m2',
      createdAt: 200,
      lastAccessedAt: 250,
      updatedAt: 210,
    });
    expect((await db.getAll('memories')).map((memory) => memory.id).sort()).toEqual([
      'm1',
      'm2',
      'm3',
      'm4',
    ]);
    expect(await revision('b')).toBe(1);
    expect(await revision('other')).toBe(1);
  });

  it('写下的记录与逐条 createMemoryWithId 写下的相同', async () => {
    const items = [input('b', 'm1', 100), { ...input('b', 'm2'), timestamps: undefined }];
    vi.useFakeTimers({ now: 5000, toFake: ['Date'] });
    try {
      await MemoryService.createMemoriesWithIds(items);
      const db = await getDB();
      const bulk = await db.getAll('memories');
      await db.clear('memories');
      for (const item of items)
        await MemoryService.createMemoryWithId(
          item.bookId,
          item.id,
          item.content,
          item.summary,
          item.timestamps,
        );
      expect(bulk).toEqual(await db.getAll('memories'));
    } finally {
      vi.useRealTimers();
    }
  });

  it('每条记忆照常进入缓存、派发变更事件并进入嵌入队列', async () => {
    const changed: Array<string | undefined> = [];
    const stop = addMemoryChangeListener((event) => changed.push(event.detail.memoryId));
    try {
      await MemoryService.createMemoriesWithIds([input('b', 'm1'), input('b', 'm2')]);
    } finally {
      stop();
    }

    expect(changed).toEqual(['m1', 'm2']);
    expect(memoryCache.size).toBe(2);
    expect(enqueue.mock.calls).toEqual([
      ['m1', 'b'],
      ['m2', 'b'],
    ]);
  });

  it('有一条不合法时整批都不写入', async () => {
    await expect(
      MemoryService.createMemoriesWithIds([input('b', 'm1'), { ...input('b', 'm2'), content: '' }]),
    ).rejects.toThrow();
    // 同一个 ID 不能同时属于两本书
    await expect(
      MemoryService.createMemoriesWithIds([input('b', 'same'), input('other', 'same')]),
    ).rejects.toThrow();

    expect(await (await getDB()).getAll('memories')).toEqual([]);
    expect(await revision('b')).toBe(0);
    expect(enqueue).not.toHaveBeenCalled();
  });

  it('allowEmptyText 时接受空正文与空摘要（同步与快照导入）', async () => {
    await MemoryService.createMemoriesWithIds([{ ...input('b', 'm1'), content: '', summary: '' }], {
      allowEmptyText: true,
    });

    expect((await (await getDB()).get('memories', 'm1'))?.content).toBe('');
  });

  it('一本书超出容量时照常淘汰最久没访问的记忆', async () => {
    const items = Array.from({ length: 501 }, (_, index) => input('b', `m${index}`, index + 1));

    await MemoryService.createMemoriesWithIds(items);

    const ids = new Set((await (await getDB()).getAll('memories')).map((memory) => memory.id));
    expect(ids.size).toBe(500);
    expect(ids.has('m0')).toBe(false);
    expect(ids.has('m500')).toBe(true);
  });

  it('空列表什么都不做', async () => {
    await MemoryService.createMemoriesWithIds([]);

    expect(await revision('b')).toBe(0);
  });
});

describe('整份导入 / 恢复的记忆一批写入', () => {
  const time = new Date('2026-01-01T00:00:00Z');
  const book: Novel = { id: 'b', title: 'b', createdAt: time, lastEdited: time };
  const memories = ['m1', 'm2', 'm3'].map((id, index) => ({
    id,
    bookId: 'b',
    content: `内容 ${id}`,
    summary: `摘要 ${id}`,
    createdAt: 100 + index,
    lastAccessedAt: 200 + index,
    updatedAt: 150 + index,
  }));

  async function start() {
    setActivePinia(createPinia());
    await useSettingsStore().loadSettings();
    await useBooksStore().loadBooks();
    return getDB();
  }

  it('导入备份：记忆不再逐条各开一个事务', async () => {
    const db = await start();
    const single = vi.spyOn(MemoryService, 'createMemoryWithId');
    const bulk = vi.spyOn(MemoryService, 'createMemoriesWithIds');

    await SyncDataService.importSettingsSnapshot({ novels: [book], memories }, 'import-memories');

    expect(single).not.toHaveBeenCalled();
    expect(bulk).toHaveBeenCalledTimes(1);
    expect(await db.getAll('memories')).toEqual(memories);
  });

  it('恢复到修订版本：记忆不再逐条各开一个事务', async () => {
    const db = await start();
    const single = vi.spyOn(MemoryService, 'createMemoryWithId');
    const bulk = vi.spyOn(MemoryService, 'createMemoriesWithIds');

    await SyncDataService.overwriteFromSnapshot({ novels: [book], memories }, 'restore-memories');

    expect(single).not.toHaveBeenCalled();
    expect(bulk).toHaveBeenCalledTimes(1);
    expect(await db.getAll('memories')).toEqual(memories);
  });

  it('恢复到修订版本：快照里的空摘要记忆照常写入', async () => {
    const db = await start();

    await SyncDataService.overwriteFromSnapshot(
      { novels: [book], memories: [{ ...memories[0]!, summary: '' }] },
      'restore-empty-summary',
    );

    expect((await db.get('memories', 'm1'))?.summary).toBe('');
  });
});
