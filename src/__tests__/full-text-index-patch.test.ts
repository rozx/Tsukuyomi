import { afterEach, describe, expect, it, vi } from 'vitest';
import './setup';
import { BookService } from '../services/book-service';
import { FullTextIndexService } from '../services/full-text-index-service';
import { LibraryPersistence } from '../services/library-persistence';
import { deleteCacheEntry } from '../utils/chapter-content-loader';
import { getDB } from '../utils/indexed-db';
import type { Novel } from '../models/novel';

function makeThreeChapterBook(bookId = 'b-fti'): Novel {
  const now = new Date('2026-01-01T00:00:00Z');
  return {
    id: bookId,
    title: '全文索引测试书',
    targetLanguage: 'zh-CN',
    createdAt: now,
    lastEdited: now,
    volumes: [
      {
        id: 'v1',
        title: { original: '卷一', translation: { id: 'vt1', translation: '', aiModelId: '' } },
        chapters: [
          {
            id: 'c1',
            title: {
              original: '第一章',
              translation: { id: 'ct1', translation: '', aiModelId: '' },
            },
            createdAt: now,
            lastEdited: now,
            content: [
              {
                id: 'p1',
                text: '星夜の塔',
                translations: [],
                selectedTranslationId: '',
              },
            ],
          },
          {
            id: 'c2',
            title: {
              original: '第二章',
              translation: { id: 'ct2', translation: '', aiModelId: '' },
            },
            createdAt: now,
            lastEdited: now,
            content: [
              {
                id: 'p2',
                text: '銀の剣',
                translations: [
                  { id: 't2', translation: '银白之剑', aiModelId: 'm1', language: 'zh-CN' },
                ],
                selectedTranslationId: 't2',
              },
            ],
          },
          {
            id: 'c3',
            title: {
              original: '第三章',
              translation: { id: 'ct3', translation: '', aiModelId: '' },
            },
            createdAt: now,
            lastEdited: now,
            content: [
              {
                id: 'p3',
                text: '月光の庭',
                translations: [],
                selectedTranslationId: '',
              },
            ],
          },
        ],
      },
    ],
  };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('P2 全文索引小批量章节增量更新', () => {
  it('已有索引时单章译文写入原地修补该章文档，后续搜索无需整书重建即可命中新旧内容', async () => {
    const book = makeThreeChapterBook();
    await BookService.saveBook(book);
    // 先构建完整 v2 索引
    await FullTextIndexService.buildIndex(book.id, book);

    const buildSpy = vi.spyOn(FullTextIndexService, 'buildIndex');
    const invalidateSpy = vi.spyOn(FullTextIndexService, 'invalidateIndex');

    await BookService.editParagraphTranslations(book.id, 'c1', 'zh-CN', [
      {
        type: 'append',
        paragraphId: 'p1',
        originalText: '星夜の塔',
        translation: { id: 't1', translation: '星夜高塔译文', aiModelId: 'm1', language: 'zh-CN' },
      },
    ]);

    // 应走增量修补，不触发整书失效
    expect(invalidateSpy).not.toHaveBeenCalled();

    const freshBook = (await BookService.getBookById(book.id))!;
    const hitNew = await FullTextIndexService.search(book.id, ['星夜高塔译文'], {
      novel: freshBook,
      language: 'zh-CN',
    });
    const hitOld = await FullTextIndexService.search(book.id, ['银白之剑'], {
      novel: freshBook,
      language: 'zh-CN',
    });

    expect(hitNew.map((r) => r.paragraph.id)).toEqual(['p1']);
    expect(hitOld.map((r) => r.paragraph.id)).toEqual(['p2']);
    // 整个写入与搜索过程不得重新触发全书 buildIndex
    expect(buildSpy).not.toHaveBeenCalled();
  });

  it('尚未构建索引时 patchChapters 安全回退到 invalidateIndex', async () => {
    const book = makeThreeChapterBook('b-fti-empty');
    await BookService.saveBook(book);
    const invalidateSpy = vi.spyOn(FullTextIndexService, 'invalidateIndex');

    await FullTextIndexService.patchChapters(book.id, ['c1']);

    expect(invalidateSpy).toHaveBeenCalledWith(book.id);
  });

  it('多标签页内存缓存落后于 IndexedDB 时，应改用最新基线索引修补而不丢弃其他标签页改动', async () => {
    const book = makeThreeChapterBook('b-fti-multitab');
    await BookService.saveBook(book);
    // 标签页 A 构建并缓存 R 版本的索引
    await FullTextIndexService.buildIndex(book.id, book);
    const cacheMap = (
      FullTextIndexService as unknown as {
        indexCache: Map<string, unknown>;
      }
    ).indexCache;
    const tabAStaleEntry = cacheMap.get(book.id);
    expect(tabAStaleEntry).toBeDefined();

    // 模拟标签页 B 修改第二章并把 IndexedDB 中的索引推进到 R+1
    await BookService.editParagraphTranslations(book.id, 'c2', 'zh-CN', [
      {
        type: 'append',
        paragraphId: 'p2',
        originalText: '銀の剣',
        translation: {
          id: 't2-tab-b',
          translation: '标签页B新译文',
          aiModelId: 'm1',
          language: 'zh-CN',
        },
      },
    ]);

    // 恢复标签页 A 陈旧的内存缓存条目（R），模拟跨标签页未清内存缓存的场景
    cacheMap.set(book.id, tabAStaleEntry);

    const buildSpy = vi.spyOn(FullTextIndexService, 'buildIndex');
    const invalidateSpy = vi.spyOn(FullTextIndexService, 'invalidateIndex');

    // 标签页 A 接着修改第一章（R+1 → R+2）
    await BookService.editParagraphTranslations(book.id, 'c1', 'zh-CN', [
      {
        type: 'append',
        paragraphId: 'p1',
        originalText: '星夜の塔',
        translation: {
          id: 't1-tab-a',
          translation: '标签页A新译文',
          aiModelId: 'm1',
          language: 'zh-CN',
        },
      },
    ]);

    // 应拒绝陈旧内存缓存，从 IndexedDB 读取 R+1 基线完成增量修补，无需失效重建
    expect(invalidateSpy).not.toHaveBeenCalled();
    expect(buildSpy).not.toHaveBeenCalled();

    const freshBook = (await BookService.getBookById(book.id))!;
    const hitTabA = await FullTextIndexService.search(book.id, ['标签页A新译文'], {
      novel: freshBook,
      language: 'zh-CN',
    });
    const hitTabB = await FullTextIndexService.search(book.id, ['标签页B新译文'], {
      novel: freshBook,
      language: 'zh-CN',
    });
    expect(hitTabA.map((r) => r.paragraph.id)).toEqual(['p1']);
    expect(hitTabB.map((r) => r.paragraph.id)).toEqual(['p2']);
  });

  it('存在未写入索引的中间版本提交时，patchChapters 必须回退到失效重建而不给旧文档赋予最新版本', async () => {
    const book = makeThreeChapterBook('b-fti-gap');
    await BookService.saveBook(book);
    // 构建版本 R 的索引
    await FullTextIndexService.buildIndex(book.id, book);

    // 模拟另一标签页直接持久化修改第二章（R → R+1），仅收到章节缓存失效而未更新全文索引（索引仍停留在 R）
    await LibraryPersistence.editParagraphTranslations(await getDB(), book.id, 'c2', 'zh-CN', [
      {
        type: 'append',
        paragraphId: 'p2',
        originalText: '銀の剣',
        translation: {
          id: 't2-unindexed',
          translation: '中间未索引译文',
          aiModelId: 'm1',
          language: 'zh-CN',
        },
      },
    ]);
    deleteCacheEntry('c2');

    const invalidateSpy = vi.spyOn(FullTextIndexService, 'invalidateIndex');

    // 本标签页修改第一章（R+1 → R+2），此时基线 R 落后于 R+1，必须回退失效
    await BookService.editParagraphTranslations(book.id, 'c1', 'zh-CN', [
      {
        type: 'append',
        paragraphId: 'p1',
        originalText: '星夜の塔',
        translation: {
          id: 't1-after-gap',
          translation: '后续第一章译文',
          aiModelId: 'm1',
          language: 'zh-CN',
        },
      },
    ]);

    expect(invalidateSpy).toHaveBeenCalledWith(book.id);

    // 后续搜索应重建完整索引并命中两章的最新内容
    const freshBook = (await BookService.getBookById(book.id))!;
    const hitC1 = await FullTextIndexService.search(book.id, ['后续第一章译文'], {
      novel: freshBook,
      language: 'zh-CN',
    });
    const hitC2 = await FullTextIndexService.search(book.id, ['中间未索引译文'], {
      novel: freshBook,
      language: 'zh-CN',
    });
    expect(hitC1.map((r) => r.paragraph.id)).toEqual(['p1']);
    expect(hitC2.map((r) => r.paragraph.id)).toEqual(['p2']);
  });
});
