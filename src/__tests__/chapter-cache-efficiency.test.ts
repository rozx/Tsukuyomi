import { afterEach, describe, expect, it, vi } from 'vitest';
import './setup';
import { BookService } from '../services/book-service';
import { useBooksStore } from '../stores/books';
import { ChapterContentService } from '../services/chapter-content-service';
import { clearCache, peekCacheEntry, setCacheEntry } from '../utils/chapter-content-loader';
import { getNovelCharCountAsync } from '../utils/novel-utils';
import { countStoredChaptersProgress } from '../services/agent-base/chapters/chapter-progress';
import { scanChapters } from '../services/agent-base/chapters/paragraph-scan';
import type { Chapter, Novel, Paragraph } from '../models/novel';

function makeParagraph(id: string, text: string, translation?: string): Paragraph {
  return {
    id,
    text,
    translations: translation
      ? [{ id: `${id}-t1`, translation, aiModelId: 'model-1', language: 'zh-CN' }]
      : [],
    selectedTranslationId: translation ? `${id}-t1` : '',
  };
}

function makeBookWithChapters(bookId: string, count: number): Novel {
  const now = new Date('2026-01-01T00:00:00Z');
  const chapters: Chapter[] = Array.from({ length: count }, (_, idx) => ({
    id: `${bookId}-c${idx + 1}`,
    title: {
      original: `第${idx + 1}话`,
      translation: { id: `t-${idx}`, translation: '', aiModelId: '' },
    },
    createdAt: now,
    lastEdited: now,
    content: [makeParagraph(`${bookId}-c${idx + 1}-p1`, `正文${idx + 1}`)],
  }));
  return {
    id: bookId,
    title: '测试长篇',
    targetLanguage: 'zh-CN',
    createdAt: now,
    lastEdited: now,
    volumes: [
      {
        id: `${bookId}-v1`,
        title: { original: '第一卷', translation: { id: 'vt-1', translation: '', aiModelId: '' } },
        chapters,
      },
    ],
  };
}

afterEach(() => {
  clearCache();
  vi.restoreAllMocks();
});

describe('P0-1 章节缓存定向失效与全书无污染读取', () => {
  it('editParagraphTranslations 仅刷新变更章节缓存，不驱逐同书其他已缓存章节', async () => {
    const novel = makeBookWithChapters('b-cache', 3);
    await BookService.saveBook(novel);
    const store = useBooksStore();
    await store.loadBooks();

    // 预热第 2、3 章缓存
    await ChapterContentService.loadChapterContent('b-cache-c2');
    await ChapterContentService.loadChapterContent('b-cache-c3');
    expect(peekCacheEntry('b-cache-c2')).toBeDefined();
    expect(peekCacheEntry('b-cache-c3')).toBeDefined();

    await store.editParagraphTranslations('b-cache', 'b-cache-c1', 'zh-CN', [
      {
        type: 'append',
        paragraphId: 'b-cache-c1-p1',
        originalText: '正文1',
        translation: {
          id: 't-new-1',
          translation: '新译文一',
          aiModelId: 'model-1',
          language: 'zh-CN',
        },
      },
    ]);

    // 未变章节必须留在缓存里，变更章节也应带有最新缓存
    expect(peekCacheEntry('b-cache-c2')?.parsed[0]?.text).toBe('正文2');
    expect(peekCacheEntry('b-cache-c3')?.parsed[0]?.text).toBe('正文3');
    expect(peekCacheEntry('b-cache-c1')?.parsed[0]?.translations[0]?.translation).toBe('新译文一');
    expect(store.lastRefreshMeta['b-cache']).toMatchObject({
      reason: 'translation-only',
      editedChapterId: 'b-cache-c1',
    });
  });

  it('keepLoadedChapterId !== chapterId 且期间发生并发写入时，不得用旧快照覆盖章节缓存', async () => {
    const novel = makeBookWithChapters('b-race', 2);
    await BookService.saveBook(novel);
    const store = useBooksStore();
    await store.loadBooks();

    const originalRefresh = store.refreshBookFromStorage.bind(store);
    let injectedConcurrentEdit = false;
    vi.spyOn(store, 'refreshBookFromStorage').mockImplementation(async (id, chapterId, options) => {
      if (!injectedConcurrentEdit) {
        injectedConcurrentEdit = true;
        // 模拟本次编辑提交后、刷新完成前另一项编辑已写入更新版本的译文
        await BookService.editParagraphTranslations('b-race', 'b-race-c1', 'zh-CN', [
          {
            type: 'append',
            paragraphId: 'b-race-c1-p1',
            originalText: '正文1',
            translation: {
              id: 't-newer',
              translation: '并发更新后的最新译文',
              aiModelId: 'model-1',
              language: 'zh-CN',
            },
          },
        ]);
      }
      return originalRefresh(id, chapterId, options);
    });

    await store.editParagraphTranslations(
      'b-race',
      'b-race-c1',
      'zh-CN',
      [
        {
          type: 'append',
          paragraphId: 'b-race-c1-p1',
          originalText: '正文1',
          translation: {
            id: 't-older',
            translation: '较旧的译文',
            aiModelId: 'model-1',
            language: 'zh-CN',
          },
        },
      ],
      undefined,
      'b-race-c2',
    );

    // 不应把较旧快照写进缓存；读取章节正文必须拿到存储里的最新译文
    const loaded = await ChapterContentService.loadChapterContent('b-race-c1');
    const selectedId = loaded?.[0]?.selectedTranslationId;
    const selectedText = loaded?.[0]?.translations.find((t) => t.id === selectedId)?.translation;
    expect(selectedText).toBe('并发更新后的最新译文');
  });

  it('editTitle 修改标题时不清空章节正文缓存', async () => {
    const novel = makeBookWithChapters('b-title', 2);
    await BookService.saveBook(novel);
    const store = useBooksStore();
    await store.loadBooks();

    await ChapterContentService.loadChapterContent('b-title-c1');
    await ChapterContentService.loadChapterContent('b-title-c2');

    await store.editTitle('b-title', 'zh-CN', {
      kind: 'chapter',
      id: 'b-title-c1',
      expectedOriginal: '第1话',
      translation: '第一章译名',
      aiModelId: 'model-1',
    });

    expect(peekCacheEntry('b-title-c1')?.parsed[0]?.text).toBe('正文1');
    expect(peekCacheEntry('b-title-c2')?.parsed[0]?.text).toBe('正文2');
  });

  it('refreshBookFromStorage 默认全量失效其他旧缓存，但会把本次已读章节写回最新缓存', async () => {
    const novel = makeBookWithChapters('b-full', 2);
    await BookService.saveBook(novel);
    const store = useBooksStore();
    await store.loadBooks();

    setCacheEntry('b-full-c1', [makeParagraph('b-full-c1-p1', '旧缓存1')]);
    setCacheEntry('b-full-c2', [makeParagraph('b-full-c2-p1', '旧缓存2')]);

    await store.refreshBookFromStorage('b-full', 'b-full-c1');

    expect(peekCacheEntry('b-full-c1')?.parsed[0]?.text).toBe('正文1');
    expect(peekCacheEntry('b-full-c2')).toBeUndefined();
  });

  it('getNovelCharCountAsync / countStoredChaptersProgress / scanChapters 遍历超过 100 章时不驱逐阅读 LRU 热点', async () => {
    const novel = makeBookWithChapters('b-big', 120);
    await BookService.saveBook(novel);
    const stored = (await BookService.getBookById('b-big'))!;

    clearCache();
    // 模拟正在阅读热点章节
    setCacheEntry('hot-reading-chapter', [makeParagraph('hot-p1', '正在阅读')]);

    const charCount = await getNovelCharCountAsync(stored);
    expect(charCount).toBeGreaterThan(0);
    expect(peekCacheEntry('hot-reading-chapter')?.parsed[0]?.text).toBe('正在阅读');
    // 全书扫描不应把其余未缓存章节塞进 LRU
    expect(peekCacheEntry('b-big-c1')).toBeUndefined();

    const chapterIds = stored.volumes![0]!.chapters!.map((c) => c.id);
    const progress = await countStoredChaptersProgress(chapterIds, 'zh-CN');
    expect(progress.size).toBe(120);
    expect(peekCacheEntry('hot-reading-chapter')?.parsed[0]?.text).toBe('正在阅读');
    expect(peekCacheEntry('b-big-c1')).toBeUndefined();

    let scanned = 0;
    for await (const entry of scanChapters(stored.volumes![0]!.chapters!)) {
      if (entry.paragraphs.length > 0) scanned += 1;
    }
    expect(scanned).toBe(120);
    expect(peekCacheEntry('hot-reading-chapter')?.parsed[0]?.text).toBe('正在阅读');
    expect(peekCacheEntry('b-big-c1')).toBeUndefined();
  });
});
