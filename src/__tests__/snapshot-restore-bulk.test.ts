import './setup';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import { getDB } from '../utils/indexed-db';
import { useBooksStore } from '../stores/books';
import { useSettingsStore } from '../stores/settings';
import { SyncDataService } from '../services/sync-data-service';
import { MemoryService } from '../services/memory-service';
import type { Novel } from '../models/novel';

afterEach(() => vi.restoreAllMocks());

const time = new Date('2026-01-01T00:00:00Z');

function book(id: string, text = '原文'): Novel {
  return {
    id,
    title: id,
    createdAt: time,
    lastEdited: time,
    volumes: [
      {
        id: `${id}-v`,
        title: '卷',
        chapters: [
          {
            id: `${id}-c`,
            title: '章',
            createdAt: time,
            lastEdited: time,
            content: [{ id: `${id}-p`, text, translations: [], selectedTranslationId: '' }],
          },
        ],
      },
    ],
  };
}

function memory(id: string, bookId: string) {
  return {
    id,
    bookId,
    content: `内容 ${id}`,
    summary: `摘要 ${id}`,
    createdAt: 1,
    lastAccessedAt: 2,
    updatedAt: 2,
    embeddings: [[1, 2]],
    embeddingModel: 'local',
  };
}

async function start() {
  setActivePinia(createPinia());
  const settings = useSettingsStore();
  await settings.loadSettings();
  const books = useBooksStore();
  await books.loadBooks();
  return { settings, books, db: await getDB() };
}

describe('恢复到修订版本：清空旧记忆', () => {
  it('旧记忆一次清空，不逐条删除，也不逐条改写同步配置', async () => {
    const { settings, books, db } = await start();
    await books.addBook(book('b1'));
    for (let i = 0; i < 30; i++) await db.put('memories', memory(`old-${i}`, 'b1'));
    const deleteMemory = vi.spyOn(MemoryService, 'deleteMemory');
    const updateGistSync = vi.spyOn(settings, 'updateGistSync');

    await SyncDataService.overwriteFromSnapshot({
      novels: [book('b1', '快照原文')],
      memories: [{ ...memory('snap', 'b1'), embeddings: undefined, embeddingModel: undefined }],
    });

    expect(deleteMemory).not.toHaveBeenCalled();
    // 同步配置的写入次数与旧记忆条数无关
    expect(updateGistSync.mock.calls.length).toBeLessThanOrEqual(2);
    expect((await db.getAll('memories')).map((item) => item.id)).toEqual(['snap']);
    expect(settings.gistSync.deletedMemoryIds ?? []).toEqual([]);
  });

  it('书库里已经没有对应书籍的旧记忆也一并清空', async () => {
    const { books, db } = await start();
    await books.addBook(book('b1'));
    await db.put('memories', memory('orphan', '已删除的书'));

    await SyncDataService.overwriteFromSnapshot({ novels: [book('b1')], memories: [] });

    expect(await db.getAll('memories')).toEqual([]);
  });

  it('写入快照失败时旧记忆连同向量原样恢复', async () => {
    const { books, db } = await start();
    await books.addBook(book('b1'));
    const original = [memory('old-1', 'b1'), memory('old-2', 'b1')];
    for (const item of original) await db.put('memories', item);
    vi.spyOn(books, 'bulkAddBooks').mockRejectedValueOnce(new Error('quota'));

    await expect(
      SyncDataService.overwriteFromSnapshot({ novels: [book('b1', '快照原文')], memories: [] }),
    ).rejects.toThrow('quota');

    expect(await db.getAll('memories')).toEqual(original);
  });
});
