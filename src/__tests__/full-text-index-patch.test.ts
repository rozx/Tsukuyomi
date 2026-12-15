import { afterEach, describe, expect, it, vi } from 'vitest';
import './setup';
import { BookService } from '../services/book-service';
import { FullTextIndexService } from '../services/full-text-index-service';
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
});
