import './setup';
import { describe, test, expect, beforeEach, afterEach, spyOn, mock } from 'bun:test';
import {
  ChapterEmbeddingService,
  splitChapterIntoChunks,
  CHUNK_TARGET_CHARS,
  PREVIEW_CHARS,
} from 'src/services/chapter-embedding-service';
import { EmbeddingService } from 'src/services/embedding-service';
import { CHAPTER_MODEL_VERSION } from 'src/services/chapter-embedding-service';
import * as chapterContentLoader from 'src/utils/chapter-content-loader';
import * as BooksStoreModule from 'src/stores/books';
import type { Paragraph, Novel } from 'src/models/novel';
import { getDB } from 'src/utils/indexed-db';

function makeParagraph(id: string, text: string, translationText?: string): Paragraph {
  if (!translationText) {
    return { id, text, selectedTranslationId: '', translations: [] };
  }
  const tid = `t-${id}`;
  return {
    id,
    text,
    selectedTranslationId: tid,
    translations: [{ id: tid, translation: translationText, aiModelId: 'model-1' }],
  };
}

/** 构造一个最小 books store mock 对象,仅含 embedChapter/queryChapters/findChaptersNeedingEmbedding 读到的字段 */
async function mockBooksStoreWith(book?: Novel): Promise<void> {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const fakeStore: any = {
    books: book ? [book] : [],
    getBookById: (id: string) => (book && book.id === id ? book : undefined),
  };
  spyOn(BooksStoreModule, 'useBooksStore').mockReturnValue(fakeStore);
  // 同时写入 IndexedDB，供 lookupChapterBookFromDB / loadBookMetaFromDB 使用
  // 跨文件运行时 fake-indexeddb 的 reset 可能有时序残留，显式清一次 books
  const db = await getDB();
  const clearTx = db.transaction('books', 'readwrite');
  await clearTx.store.clear();
  await clearTx.done;
  if (book) {
    await db.put('books', book);
  }
}

/**
 * 显式清空 chapter-embeddings store。
 * setup.ts 的 resetDbForTests 在跨文件运行时会因 fake-indexeddb 时序问题残留数据,
 * 显式清理更稳妥。
 */
async function clearChapterEmbeddingsStore(): Promise<void> {
  const db = await getDB();
  const tx = db.transaction('chapter-embeddings', 'readwrite');
  await tx.store.clear();
  await tx.done;
}

describe('ChapterEmbeddingService.splitChapterIntoChunks', () => {
  test('小章节合并为单个 chunk', () => {
    const paragraphs = [
      makeParagraph('p1', '第一段原文', '第一段译文'),
      makeParagraph('p2', '第二段原文', '第二段译文'),
    ];
    const chunks = splitChapterIntoChunks(paragraphs);

    expect(chunks).toHaveLength(1);
    expect(chunks[0]!.chunkIndex).toBe(0);
    expect(chunks[0]!.text).toContain('第一段原文');
    expect(chunks[0]!.text).not.toContain('第一段译文');
    expect(chunks[0]!.text).toContain('第二段原文');
    expect(chunks[0]!.text).not.toContain('第二段译文');
    expect(chunks[0]!.snippet).toContain('第一段译文');
    expect(chunks[0]!.snippet).toContain('第二段译文');
    expect(chunks[0]!.snippet.length).toBeLessThanOrEqual(PREVIEW_CHARS);
  });

  test('空段落被跳过且不创建空 chunk', () => {
    const paragraphs = [
      makeParagraph('p1', '有内容', '译文'),
      makeParagraph('p2', '', ''),
      makeParagraph('p3', '   ', '   '),
      makeParagraph('p4', '再有内容', '译文'),
    ];
    const chunks = splitChapterIntoChunks(paragraphs);

    expect(chunks).toHaveLength(1);
    expect(chunks[0]!.text).toContain('有内容');
    expect(chunks[0]!.text).toContain('再有内容');
  });

  test('累计字符超过目标时切新 chunk,不破段落', () => {
    const longText = 'あ'.repeat(600);
    const paragraphs = [
      makeParagraph('p1', longText),
      makeParagraph('p2', longText),
      makeParagraph('p3', longText),
    ];
    const chunks = splitChapterIntoChunks(paragraphs);

    expect(chunks.length).toBeGreaterThanOrEqual(2);
    expect(chunks[0]!.text).toContain(longText);
    const joined = chunks.map((c) => c.text).join('\n');
    const occurrences = joined.split(longText).length - 1;
    expect(occurrences).toBe(3);
  });

  test('约 100 字即切块,避免多个短对话场景被合并后稀释', () => {
    const paragraphs = [
      makeParagraph('p1', '甲'.repeat(40)),
      makeParagraph('p2', '乙'.repeat(40)),
      makeParagraph('p3', '丙'.repeat(40)),
    ];
    const chunks = splitChapterIntoChunks(paragraphs);

    expect(chunks).toHaveLength(2);
    expect(chunks[0]!.text).toContain('甲'.repeat(40));
    expect(chunks[0]!.text).toContain('乙'.repeat(40));
    expect(chunks[1]!.text).toBe('丙'.repeat(40));
  });

  test('单段超长(> CHUNK_TARGET_CHARS)独占一个 chunk', () => {
    const huge = 'か'.repeat(CHUNK_TARGET_CHARS + 100);
    const paragraphs = [makeParagraph('p1', '短段', '短译'), makeParagraph('p2', huge)];
    const chunks = splitChapterIntoChunks(paragraphs);

    expect(chunks).toHaveLength(2);
    expect(chunks[0]!.text).toContain('短段');
    expect(chunks[1]!.text).toBe(huge);
  });

  test('无译文段落仅用原文', () => {
    const paragraphs = [makeParagraph('p1', '原文-only')];
    const chunks = splitChapterIntoChunks(paragraphs);

    expect(chunks).toHaveLength(1);
    expect(chunks[0]!.text).toBe('原文-only');
  });

  test('语义输入只用原文，关键词和预览拼接目标译文', () => {
    const paragraphs = [makeParagraph('p1', '原文', '译文')];
    const chunks = splitChapterIntoChunks(paragraphs);

    expect(chunks[0]!.text).toBe('原文');
    expect(chunks[0]!.snippet).toBe('原文\n译文');
  });

  test('有无译文不改变原文的语义输入或切块边界', () => {
    const source = Array.from({ length: 3 }, (_, i) => makeParagraph(`p${i}`, 'あ'.repeat(40)));
    const translated = source.map((p) => makeParagraph(p.id, p.text, '译'.repeat(100)));
    const sourceChunks = splitChapterIntoChunks(source);
    const translatedChunks = splitChapterIntoChunks(translated);
    expect(translatedChunks.map(({ text, chunkIndex }) => ({ text, chunkIndex }))).toEqual(
      sourceChunks.map(({ text, chunkIndex }) => ({ text, chunkIndex })),
    );
    expect(translatedChunks[0]!.snippet).toContain('译');
  });

  test('chunkIndex 从 0 递增', () => {
    const longText = 'あ'.repeat(800);
    const paragraphs = Array.from({ length: 5 }, (_, i) => makeParagraph(`p${i}`, longText));
    const chunks = splitChapterIntoChunks(paragraphs);

    for (let i = 0; i < chunks.length; i++) {
      expect(chunks[i]!.chunkIndex).toBe(i);
    }
  });
});

describe('ChapterEmbeddingService.writeChunksForChapter + getChunksForChapter', () => {
  beforeEach(async () => {
    await clearChapterEmbeddingsStore();
  });

  afterEach(() => {
    mock.restore();
  });

  test('写入后能按 chapterId 读回,chunkIndex 升序', async () => {
    await ChapterEmbeddingService.writeChunksForChapter('ch-1', 'book-1', [
      { kind: 'content', chunkIndex: 1, vector: [0.2], textSnippet: 'b' },
      { kind: 'content', chunkIndex: 0, vector: [0.1], textSnippet: 'a' },
      { kind: 'content', chunkIndex: 2, vector: [0.3], textSnippet: 'c' },
    ]);

    const chunks = await ChapterEmbeddingService.getChunksForChapter('ch-1');
    expect(chunks).toHaveLength(3);
    expect(chunks[0]!.chunkIndex).toBe(0);
    expect(chunks[1]!.chunkIndex).toBe(1);
    expect(chunks[2]!.chunkIndex).toBe(2);
    expect(chunks[0]!.textSnippet).toBe('a');
    expect(chunks[0]!.model).toBe(CHAPTER_MODEL_VERSION);
    expect(chunks[0]!.bookId).toBe('book-1');
  });

  test('二次写入会原子替换(旧 chunk 被清除)', async () => {
    await ChapterEmbeddingService.writeChunksForChapter('ch-1', 'book-1', [
      { kind: 'content', chunkIndex: 0, vector: [0.1], textSnippet: 'old-a' },
      { kind: 'content', chunkIndex: 1, vector: [0.2], textSnippet: 'old-b' },
      { kind: 'content', chunkIndex: 2, vector: [0.3], textSnippet: 'old-c' },
    ]);

    await ChapterEmbeddingService.writeChunksForChapter('ch-1', 'book-1', [
      { kind: 'content', chunkIndex: 0, vector: [0.9], textSnippet: 'new-a' },
    ]);

    const chunks = await ChapterEmbeddingService.getChunksForChapter('ch-1');
    expect(chunks).toHaveLength(1);
    expect(chunks[0]!.textSnippet).toBe('new-a');
  });

  test('deleteChunksForChapter 清空指定章节', async () => {
    await ChapterEmbeddingService.writeChunksForChapter('ch-1', 'book-1', [
      { kind: 'content', chunkIndex: 0, vector: [0.1], textSnippet: 'a' },
    ]);
    await ChapterEmbeddingService.writeChunksForChapter('ch-2', 'book-1', [
      { kind: 'content', chunkIndex: 0, vector: [0.2], textSnippet: 'b' },
    ]);

    await ChapterEmbeddingService.deleteChunksForChapter('ch-1');

    expect(await ChapterEmbeddingService.getChunksForChapter('ch-1')).toHaveLength(0);
    expect(await ChapterEmbeddingService.getChunksForChapter('ch-2')).toHaveLength(1);
  });

  test('getChunksForBook 返回整本书的 chunk', async () => {
    await ChapterEmbeddingService.writeChunksForChapter('ch-1', 'book-1', [
      { kind: 'content', chunkIndex: 0, vector: [0.1], textSnippet: 'a' },
    ]);
    await ChapterEmbeddingService.writeChunksForChapter('ch-2', 'book-1', [
      { kind: 'content', chunkIndex: 0, vector: [0.2], textSnippet: 'b' },
    ]);
    await ChapterEmbeddingService.writeChunksForChapter('ch-3', 'book-2', [
      { kind: 'content', chunkIndex: 0, vector: [0.3], textSnippet: 'c' },
    ]);

    const book1 = await ChapterEmbeddingService.getChunksForBook('book-1');
    expect(book1).toHaveLength(2);
    const ids = book1.map((c) => c.chapterId).sort();
    expect(ids).toEqual(['ch-1', 'ch-2']);
  });
});

describe('ChapterEmbeddingService.embedChapter', () => {
  beforeEach(async () => {
    await clearChapterEmbeddingsStore();
    spyOn(EmbeddingService, 'isReady').mockReturnValue(true);
  });

  afterEach(() => {
    mock.restore();
  });

  test('章节不存在于 store 时清空已有 chunks', async () => {
    await ChapterEmbeddingService.writeChunksForChapter('orphan', 'book-X', [
      { kind: 'content', chunkIndex: 0, vector: [0.5], textSnippet: 'stale' },
    ]);
    expect(await ChapterEmbeddingService.getChunksForChapter('orphan')).toHaveLength(1);

    await mockBooksStoreWith(undefined);

    await ChapterEmbeddingService.embedChapter('orphan');

    expect(await ChapterEmbeddingService.getChunksForChapter('orphan')).toHaveLength(0);
  });

  test('段落为空时清空已有 chunks,不调用 embedBatch', async () => {
    await ChapterEmbeddingService.writeChunksForChapter('ch-empty', 'book-1', [
      { kind: 'content', chunkIndex: 0, vector: [0.5], textSnippet: 'stale' },
    ]);

    const book: Novel = {
      id: 'book-1',
      title: 'T',
      lastEdited: new Date(),
      createdAt: new Date(),
      volumes: [
        {
          id: 'v1',
          title: 'V',
          chapters: [
            {
              id: 'ch-empty',
              title: 'C',
              lastEdited: new Date(),
              createdAt: new Date(),
            },
          ],
        },
      ],
    };
    await mockBooksStoreWith(book);

    await (
      await getDB()
    ).put('chapter-contents', {
      chapterId: 'ch-1',
      bookId: 'book-1',
      content: JSON.stringify([]),
      lastModified: new Date().toISOString(),
    });
    const embedSpy = spyOn(EmbeddingService, 'embedBatch').mockResolvedValue([]);

    await ChapterEmbeddingService.embedChapter('ch-empty');

    expect(embedSpy).not.toHaveBeenCalled();
    expect(await ChapterEmbeddingService.getChunksForChapter('ch-empty')).toHaveLength(0);
  });

  test('EmbeddingService 未就绪时抛错,不写入', async () => {
    (
      EmbeddingService.isReady as unknown as { mockReturnValue: (v: boolean) => void }
    ).mockReturnValue(false);
    const book: Novel = {
      id: 'book-1',
      title: 'T',
      lastEdited: new Date(),
      createdAt: new Date(),
      volumes: [
        {
          id: 'v1',
          title: 'V',
          chapters: [
            {
              id: 'ch-1',
              title: 'C',
              lastEdited: new Date(),
              createdAt: new Date(),
            },
          ],
        },
      ],
    };
    await mockBooksStoreWith(book);
    await (
      await getDB()
    ).put('chapter-contents', {
      chapterId: 'ch-1',
      bookId: 'book-1',
      content: JSON.stringify([makeParagraph('p1', '原文', '译文')]),
      lastModified: new Date().toISOString(),
    });

    await (expect(ChapterEmbeddingService.embedChapter('ch-1')).rejects.toThrow(
      /未就绪/,
    ) as unknown as Promise<void>);
    expect(await ChapterEmbeddingService.getChunksForChapter('ch-1')).toHaveLength(0);
  });

  test('正常流程:切 chunk → embedBatch → 写入 store', async () => {
    const book: Novel = {
      id: 'book-1',
      title: 'T',
      lastEdited: new Date(),
      createdAt: new Date(),
      volumes: [
        {
          id: 'v1',
          title: 'V',
          chapters: [
            {
              id: 'ch-1',
              title: 'C',
              lastEdited: new Date(),
              createdAt: new Date(),
            },
          ],
        },
      ],
    };
    await mockBooksStoreWith(book);
    await (
      await getDB()
    ).put('chapter-contents', {
      chapterId: 'ch-1',
      bookId: 'book-1',
      content: JSON.stringify([
        makeParagraph('p1', '原文1', '译文1'),
        makeParagraph('p2', '原文2', '译文2'),
      ]),
      lastModified: new Date().toISOString(),
    });
    const embedSpy = spyOn(EmbeddingService, 'embedBatch').mockImplementation((texts) =>
      Promise.resolve(texts.map(() => new Float32Array([0.1, 0.2]))),
    );

    await ChapterEmbeddingService.embedChapter('ch-1');

    expect(embedSpy).toHaveBeenCalledTimes(1);
    const chunks = await ChapterEmbeddingService.getChunksForChapter('ch-1');
    expect(chunks).toHaveLength(2);
    expect(chunks[0]!.bookId).toBe('book-1');
    expect(chunks[0]!.vector).toHaveLength(2);
    expect(chunks[0]!.vector[0]).toBeCloseTo(0.1, 5);
    expect(chunks[0]!.vector[1]).toBeCloseTo(0.2, 5);
    expect(chunks[0]!.model).toBe(CHAPTER_MODEL_VERSION);
  });

  test('对账读写之间后台写入了新鲜向量时，不删除这批向量', async () => {
    const book: Novel = {
      id: 'book-race',
      title: 'T',
      lastEdited: new Date(),
      createdAt: new Date(),
      volumes: [
        {
          id: 'v1',
          title: 'V',
          chapters: [{ id: 'ch-race', title: 'C', lastEdited: new Date(), createdAt: new Date() }],
        },
      ],
    };
    await mockBooksStoreWith(book);
    const db = await getDB();
    await db.put('chapter-contents', {
      chapterId: 'ch-race',
      bookId: 'book-race',
      content: JSON.stringify([makeParagraph('p1', '原文1', '译文1')]),
      lastModified: new Date().toISOString(),
    });
    spyOn(EmbeddingService, 'embedBatch').mockImplementation((texts) =>
      Promise.resolve(texts.map(() => new Float32Array([0.1, 0.2]))),
    );
    await ChapterEmbeddingService.embedChapter('ch-race');

    // 保存新鲜向量（含键），再把库里的行改成输入与语义签名都过期，模拟对账读阶段看到的旧缓存
    const fresh: Array<{ key: IDBValidKey; value: unknown }> = [];
    let cursor = await db.transaction('chapter-embeddings').store.openCursor();
    while (cursor) {
      fresh.push({ key: cursor.primaryKey, value: cursor.value });
      cursor = await cursor.continue();
    }
    expect(fresh.length).toBeGreaterThan(0);
    for (const row of fresh) {
      await db.put(
        'chapter-embeddings',
        { ...(row.value as object), inputSignature: 'old', semanticSignature: 'old' } as never,
        row.key as never,
      );
    }

    // 对账在读阶段之后计算签名：此时后台嵌入写回了匹配当前输入的新鲜向量
    const originalDigest = crypto.subtle.digest.bind(crypto.subtle);
    let restored = false;
    spyOn(crypto.subtle, 'digest').mockImplementation(async (algorithm, data) => {
      if (!restored) {
        restored = true;
        for (const row of fresh) {
          await db.put('chapter-embeddings', row.value as never, row.key as never);
        }
      }
      return originalDigest(algorithm, data);
    });

    const results = await ChapterEmbeddingService.reconcileChaptersForBook(
      'book-race',
      ['ch-race'],
      { deleteStale: true },
    );

    expect(restored).toBe(true);
    expect(results.get('ch-race')).toBe('fresh');
    expect(await ChapterEmbeddingService.getChunksForChapter('ch-race')).toHaveLength(fresh.length);
  });
});

describe('ChapterEmbeddingService.queryChapters', () => {
  beforeEach(async () => {
    await clearChapterEmbeddingsStore();
    spyOn(EmbeddingService, 'isReady').mockReturnValue(true);
  });

  afterEach(() => {
    mock.restore();
  });

  test('无 chunk 时返回空数组', async () => {
    spyOn(EmbeddingService, 'embed').mockResolvedValue(new Float32Array([1, 0]));
    await mockBooksStoreWith(undefined);

    const result = await ChapterEmbeddingService.queryChapters('book-empty', 'query');
    expect(result).toEqual([]);
  });

  test('空 query 抛错', async () => {
    await (expect(
      ChapterEmbeddingService.queryChapters('book-1', ''),
    ).rejects.toThrow() as unknown as Promise<void>);
    await (expect(
      ChapterEmbeddingService.queryChapters('book-1', '   '),
    ).rejects.toThrow() as unknown as Promise<void>);
  });

  test('EmbeddingService 未就绪时抛错', async () => {
    (
      EmbeddingService.isReady as unknown as { mockReturnValue: (v: boolean) => void }
    ).mockReturnValue(false);
    await (expect(ChapterEmbeddingService.queryChapters('book-1', 'q')).rejects.toThrow(
      /未就绪/,
    ) as unknown as Promise<void>);
  });

  test('按 chapterId 聚合并过滤低置信度候选', async () => {
    spyOn(EmbeddingService, 'embed').mockResolvedValue(new Float32Array([1, 0]));

    const book: Novel = {
      id: 'book-1',
      title: 'T',
      lastEdited: new Date(),
      createdAt: new Date(),
      volumes: [
        {
          id: 'v1',
          title: 'V',
          chapters: [
            { id: 'ch-A', title: 'A', lastEdited: new Date(), createdAt: new Date() },
            { id: 'ch-B', title: 'B', lastEdited: new Date(), createdAt: new Date() },
            { id: 'ch-C', title: 'C', lastEdited: new Date(), createdAt: new Date() },
          ],
        },
      ],
    };
    await mockBooksStoreWith(book);

    await ChapterEmbeddingService.writeChunksForChapter('ch-A', 'book-1', [
      { kind: 'content', chunkIndex: 0, vector: [0.3, 1], textSnippet: 'A-0 (low)' },
      { kind: 'content', chunkIndex: 1, vector: [0.9, 1], textSnippet: 'A-1 (high)' },
    ]);
    await ChapterEmbeddingService.writeChunksForChapter('ch-B', 'book-1', [
      { kind: 'content', chunkIndex: 0, vector: [0.5, 1], textSnippet: 'B-0' },
    ]);
    await ChapterEmbeddingService.writeChunksForChapter('ch-C', 'book-1', [
      { kind: 'content', chunkIndex: 0, vector: [0.1, 1], textSnippet: 'C-0' },
    ]);

    const result = await ChapterEmbeddingService.queryChapters('book-1', 'q', 3);

    // Bekko 中 B 的 0.447 余弦属于有效证据，C 的 0.100 仍应被过滤。
    expect(result).toHaveLength(2);
    expect(result[0]!.chapter_id).toBe('ch-A');
    expect(result[0]!.title).toBe('A');
    expect(result[0]!.preview).toBe('A-1 (high)');
    expect(result[1]!.chapter_id).toBe('ch-B');
  });

  test('limit 默认为 5, 超出数量时截断', async () => {
    spyOn(EmbeddingService, 'embed').mockResolvedValue(new Float32Array([1, 0]));
    const chapters = Array.from({ length: 12 }, (_, i) => ({
      id: `ch-${i}`,
      title: `C${i}`,
      lastEdited: new Date(),
      createdAt: new Date(),
    }));
    const book: Novel = {
      id: 'book-1',
      title: 'T',
      lastEdited: new Date(),
      createdAt: new Date(),
      volumes: [{ id: 'v1', title: 'V', chapters }],
    };
    await mockBooksStoreWith(book);
    const semanticCosines = [0.99, 0.95, 0.91, 0.87, 0.83, 0.79, 0.2, 0.19, 0.18, 0.17, 0.16, 0.15];
    for (let i = 0; i < semanticCosines.length; i++) {
      const cosine = semanticCosines[i]!;
      await ChapterEmbeddingService.writeChunksForChapter(`ch-${i}`, 'book-1', [
        {
          kind: 'content',
          chunkIndex: 0,
          vector: [cosine, Math.sqrt(1 - cosine * cosine)],
          textSnippet: `snippet-${i}`,
        },
      ]);
    }

    const result = await ChapterEmbeddingService.queryChapters('book-1', 'query');
    expect(result).toHaveLength(5);
  });
});

describe('ChapterEmbeddingService.findChaptersNeedingEmbedding', () => {
  beforeEach(async () => {
    await clearChapterEmbeddingsStore();
  });

  afterEach(async () => {
    mock.restore();
    await clearChapterEmbeddingsStore();
  });

  test('无 chunk 的非空章节被视为需要嵌入，空章节被跳过不入队', async () => {
    const book: Novel = {
      id: 'book-1',
      title: 'T',
      lastEdited: new Date(),
      createdAt: new Date(),
      volumes: [
        {
          id: 'v1',
          title: 'V',
          chapters: [
            { id: 'ch-1', title: 'A', lastEdited: new Date(), createdAt: new Date() },
            { id: 'ch-2', title: 'B', lastEdited: new Date(), createdAt: new Date() },
            { id: 'ch-empty', title: 'Empty', lastEdited: new Date(), createdAt: new Date() },
            { id: 'ch-blank', title: 'Blank', lastEdited: new Date(), createdAt: new Date() },
          ],
        },
      ],
    };
    await mockBooksStoreWith(book);
    const db = await getDB();
    await db.put('chapter-contents', {
      chapterId: 'ch-1',
      bookId: 'book-1',
      content: JSON.stringify([makeParagraph('p1', '正文1')]),
      lastModified: new Date().toISOString(),
    });
    await db.put('chapter-contents', {
      chapterId: 'ch-2',
      bookId: 'book-1',
      content: JSON.stringify([makeParagraph('p2', '正文2')]),
      lastModified: new Date().toISOString(),
    });
    await db.put('chapter-contents', {
      chapterId: 'ch-blank',
      bookId: 'book-1',
      content: JSON.stringify([makeParagraph('p3', '   ')]),
      lastModified: new Date().toISOString(),
    });

    const result = await ChapterEmbeddingService.findChaptersNeedingEmbedding('book-1');
    expect(result.sort()).toEqual(['ch-1', 'ch-2']);
  });

  test('有 chunk 但模型版本过期的非空章节被标记需要重算', async () => {
    const book: Novel = {
      id: 'book-1',
      title: 'T',
      lastEdited: new Date(),
      createdAt: new Date(),
      volumes: [
        {
          id: 'v1',
          title: 'V',
          chapters: [
            { id: 'ch-current', title: 'A', lastEdited: new Date(), createdAt: new Date() },
            { id: 'ch-stale', title: 'B', lastEdited: new Date(), createdAt: new Date() },
          ],
        },
      ],
    };
    await mockBooksStoreWith(book);
    const db = await getDB();
    await db.put('chapter-contents', {
      chapterId: 'ch-current',
      bookId: 'book-1',
      content: JSON.stringify([makeParagraph('p1', '正文当前')]),
      lastModified: new Date().toISOString(),
    });
    await db.put('chapter-contents', {
      chapterId: 'ch-stale',
      bookId: 'book-1',
      content: JSON.stringify([makeParagraph('p2', '正文过期')]),
      lastModified: new Date().toISOString(),
    });

    await ChapterEmbeddingService.writeChunksForChapter('ch-current', 'book-1', [
      { kind: 'content', chunkIndex: 0, vector: [0.1], textSnippet: '正文当前' },
      { kind: 'title', chunkIndex: 0, vector: [0.2], textSnippet: '[章] A\n\n正文当前' },
    ]);
    const tx = db.transaction('chapter-embeddings', 'readwrite');
    await tx.store.put(
      {
        chapterId: 'ch-stale',
        bookId: 'book-1',
        kind: 'content',
        chunkIndex: 0,
        vector: [0.2],
        textSnippet: 'stale',
        model: 'old-model@128',
        updatedAt: Date.now(),
      },
      'ch-stale:content:0',
    );
    await tx.done;

    const result = await ChapterEmbeddingService.findChaptersNeedingEmbedding('book-1');
    expect(result).toEqual(['ch-stale']);
  });

  test('getBookEmbeddingStats 排除空章节与孤儿 chunk，并与扫描规则完全一致', async () => {
    const book: Novel = {
      id: 'book-stats',
      title: 'Stats',
      targetLanguage: 'zh-CN',
      lastEdited: new Date(),
      createdAt: new Date(),
      volumes: [
        {
          id: 'v1',
          title: 'V',
          chapters: [
            { id: 'ch-fresh', title: 'Fresh', lastEdited: new Date(), createdAt: new Date() },
            { id: 'ch-stale-model', title: 'Old', lastEdited: new Date(), createdAt: new Date() },
            { id: 'ch-wrong-lang', title: 'Lang', lastEdited: new Date(), createdAt: new Date() },
            { id: 'ch-no-title', title: 'NoTitle', lastEdited: new Date(), createdAt: new Date() },
            { id: 'ch-missing', title: 'Miss', lastEdited: new Date(), createdAt: new Date() },
            { id: 'ch-empty', title: 'Empty', lastEdited: new Date(), createdAt: new Date() },
          ],
        },
      ],
    };
    await mockBooksStoreWith(book);
    const db = await getDB();
    for (const id of ['ch-fresh', 'ch-stale-model', 'ch-wrong-lang', 'ch-no-title', 'ch-missing']) {
      await db.put('chapter-contents', {
        chapterId: id,
        bookId: 'book-stats',
        content: JSON.stringify([makeParagraph(`p-${id}`, `正文-${id}`)]),
        lastModified: new Date().toISOString(),
      });
    }

    // ch-fresh: 完整且最新
    await ChapterEmbeddingService.writeChunksForChapter('ch-fresh', 'book-stats', [
      { kind: 'content', chunkIndex: 0, vector: [0.1], textSnippet: '正文-ch-fresh' },
      { kind: 'title', chunkIndex: 0, vector: [0.2], textSnippet: '[章] Fresh\n\n正文-ch-fresh' },
    ]);
    // ch-stale-model: 旧模型
    await db.put(
      'chapter-embeddings',
      {
        chapterId: 'ch-stale-model',
        bookId: 'book-stats',
        kind: 'content',
        chunkIndex: 0,
        vector: [0.1],
        textSnippet: 'old',
        model: 'old-model',
        targetLanguage: 'zh-CN',
        inputSignature: 'sig',
        updatedAt: 1,
      },
      'ch-stale-model:content:0',
    );
    // ch-wrong-lang: 语言不匹配（且无 semanticSignature 无法自动复用）
    await db.put(
      'chapter-embeddings',
      {
        chapterId: 'ch-wrong-lang',
        bookId: 'book-stats',
        kind: 'content',
        chunkIndex: 0,
        vector: [0.1],
        textSnippet: 'en',
        model: CHAPTER_MODEL_VERSION,
        targetLanguage: 'en-US',
        inputSignature: 'sig-en',
        updatedAt: 1,
      },
      'ch-wrong-lang:content:0',
    );
    // ch-no-title: 只有 content 缺 title chunk
    await ChapterEmbeddingService.writeChunksForChapter('ch-no-title', 'book-stats', [
      { kind: 'content', chunkIndex: 0, vector: [0.1], textSnippet: '正文-ch-no-title' },
    ]);
    // 孤儿 chunk（所属章节已被删除）
    await db.put(
      'chapter-embeddings',
      {
        chapterId: 'ch-deleted-orphan',
        bookId: 'book-stats',
        kind: 'content',
        chunkIndex: 0,
        vector: [0.1],
        textSnippet: 'orphan',
        model: CHAPTER_MODEL_VERSION,
        targetLanguage: 'zh-CN',
        inputSignature: 'sig',
        updatedAt: 1,
      },
      'ch-deleted-orphan:content:0',
    );

    const stats = await ChapterEmbeddingService.getBookEmbeddingStats('book-stats');
    // 可嵌入章节共 5 章（排除 ch-empty 与 ch-deleted-orphan），1 章最新，3 章 stale，1 章 missing
    expect(stats).toEqual({ embedded: 1, total: 5, stale: 3 });

    const needing = await ChapterEmbeddingService.findChaptersNeedingEmbedding('book-stats');
    expect(needing.sort()).toEqual(['ch-missing', 'ch-no-title', 'ch-stale-model', 'ch-wrong-lang']);
  });
});
