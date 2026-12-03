import './setup';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { getDB } from '../utils/indexed-db';
import { clearCache, loadChapterContent, peekCacheEntry } from '../utils/chapter-content-loader';
import { maintainChapterContent } from '../services/chapter-content-maintenance';
import { ChapterEmbeddingService } from '../services/chapter-embedding-service';
import { LibraryPersistence } from '../services/library-persistence';
import type { Novel } from '../models/novel';

const time = new Date('2026-01-01T00:00:00Z');
const BIG = 30;

function book(id: string, chapters: number): Novel {
  return {
    id,
    title: id,
    createdAt: time,
    lastEdited: time,
    volumes: [
      {
        id: `${id}-v`,
        title: '卷',
        chapters: Array.from({ length: chapters }, (_, index) => ({
          id: `${id}-c${index}`,
          title: `章 ${index}`,
          createdAt: time,
          lastEdited: time,
          content: [
            {
              id: `${id}-c${index}-p`,
              text: `原文 ${index}`,
              translations: [],
              selectedTranslationId: '',
            },
          ],
        })),
      },
    ],
  };
}

const bigIds = Array.from({ length: BIG }, (_, index) => `big-c${index}`);

async function seed() {
  const db = await getDB();
  await LibraryPersistence.saveBooks(db, [book('big', BIG), book('other', 1)]);
  clearCache();
  return db;
}

beforeEach(() => clearCache());
afterEach(() => vi.restoreAllMocks());

describe('一次维护很多章（整本替换、整库恢复、回滚）', () => {
  it('不把这些章节灌进缓存，正在读的章节留在缓存里', async () => {
    await seed();
    await loadChapterContent('other-c0');

    await maintainChapterContent('big', bigIds);

    expect(peekCacheEntry('other-c0')).toBeTruthy();
    expect(bigIds.filter((id) => peekCacheEntry(id) !== undefined)).toEqual([]);
    // 没进缓存的章节照常能读到
    expect((await loadChapterContent('big-c7'))?.[0]?.text).toBe('原文 7');
  });

  it('原本在缓存里的章节刷新成数据库里的当前正文', async () => {
    const db = await seed();
    await loadChapterContent('big-c3');
    const stored = (await db.get('chapter-contents', 'big-c3'))!;
    await db.put('chapter-contents', {
      ...stored,
      content: JSON.stringify([
        { id: 'big-c3-p', text: '恢复后的原文', translations: [], selectedTranslationId: '' },
      ]),
    });

    await maintainChapterContent('big', bigIds);

    expect(peekCacheEntry('big-c3')?.parsed[0]?.text).toBe('恢复后的原文');
    expect(bigIds.filter((id) => peekCacheEntry(id) !== undefined)).toEqual(['big-c3']);
  });

  it('已经没有正文的章节不留在缓存里，并清掉它的向量', async () => {
    const db = await seed();
    await loadChapterContent('big-c4');
    await db.delete('chapter-contents', 'big-c4');
    await db.delete('chapter-contents', 'big-c5');
    const reconcile = vi
      .spyOn(ChapterEmbeddingService, 'reconcileChaptersForBook')
      .mockResolvedValue(new Map());
    const deleteChunks = vi
      .spyOn(ChapterEmbeddingService, 'deleteChunksForChapter')
      .mockResolvedValue(undefined);

    await maintainChapterContent('big', bigIds);

    expect(peekCacheEntry('big-c4')).toBeUndefined();
    expect(deleteChunks.mock.calls.map((call) => call[0])).toEqual(['big-c4', 'big-c5']);
    expect(reconcile).toHaveBeenCalledWith(
      'big',
      bigIds.filter((id) => id !== 'big-c4' && id !== 'big-c5'),
      { deleteStale: true },
    );
  });

  it('没在缓存里的章节只确认记录在不在，不读出正文', async () => {
    await seed();
    vi.spyOn(ChapterEmbeddingService, 'reconcileChaptersForBook').mockResolvedValue(new Map());
    const originalGet = Reflect.get(IDBObjectStore.prototype, 'get');
    let contentReads = 0;
    vi.spyOn(IDBObjectStore.prototype, 'get').mockImplementation(function (
      this: IDBObjectStore,
      ...args: Parameters<typeof originalGet>
    ) {
      if (this.name === 'chapter-contents') contentReads++;
      return originalGet.apply(this, args);
    });

    await maintainChapterContent('big', bigIds);

    expect(contentReads).toBe(0);
  });
});

describe('一次维护少量章节（保存、导入几章）', () => {
  it('照旧把当前正文填进缓存', async () => {
    await seed();

    await maintainChapterContent('big', ['big-c1', 'big-c2']);

    expect(peekCacheEntry('big-c1')?.parsed[0]?.text).toBe('原文 1');
    expect(peekCacheEntry('big-c2')?.parsed[0]?.text).toBe('原文 2');
  });
});
