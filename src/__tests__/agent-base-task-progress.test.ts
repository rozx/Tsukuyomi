import './setup';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Chapter, Novel, Paragraph } from 'src/models/novel';
import {
  findFirstNonEmptyParagraphId,
  findTranslationReviewBlocker,
  loadStoredTranslations,
  loadSubmissionParagraphs,
} from 'src/services/agent-base/tasks/task-progress';
import { BookService } from 'src/services/book-service';
import { ChapterContentService } from 'src/services/chapter-content-service';

function paragraph(id: string, text: string, translation?: string): Paragraph {
  return {
    id,
    text,
    selectedTranslationId: translation ? `${id}-t` : '',
    translations: translation
      ? [{ id: `${id}-t`, translation, aiModelId: 'model', language: 'zh-CN' }]
      : [],
  } as unknown as Paragraph;
}

function chapter(id: string, title: unknown, content?: Paragraph[]): Chapter {
  return { id, title, ...(content ? { content } : {}) } as unknown as Chapter;
}

function book(chapters: Chapter[] | undefined): Novel {
  return {
    id: 'book-1',
    title: '书',
    ...(chapters ? { volumes: [{ id: 'volume-1', title: '卷', chapters }] } : {}),
  } as unknown as Novel;
}

const translatedTitle = {
  original: '第一章',
  translation: { id: 'title-t', translation: '第一章译', aiModelId: 'model' },
};
const untranslatedTitle = { original: '第一章' };

function stubStorage(stored: Novel | undefined, contents: Record<string, Paragraph[]>) {
  vi.spyOn(BookService, 'getBookById').mockResolvedValue(stored);
  return vi
    .spyOn(ChapterContentService, 'loadChapterContent')
    .mockImplementation((id: string) => Promise.resolve(contents[id]));
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('基底 · 提交译文前取出要对照的段落', () => {
  it('书不存在：BOOK_NOT_FOUND', async () => {
    stubStorage(undefined, {});
    expect(
      await loadSubmissionParagraphs({ bookId: 'book-1', chapterId: 'c1', wantedIds: new Set() }),
    ).toEqual({ paragraphs: [], issue: 'BOOK_NOT_FOUND' });
  });

  it('书没有卷：BOOK_NO_VOLUMES，带回这本书', async () => {
    const stored = book(undefined);
    stubStorage(stored, {});
    expect(
      await loadSubmissionParagraphs({ bookId: 'book-1', chapterId: 'c1', wantedIds: new Set() }),
    ).toEqual({ book: stored, paragraphs: [], issue: 'BOOK_NO_VOLUMES' });
  });

  it('章节不存在：CHAPTER_NOT_FOUND', async () => {
    const stored = book([chapter('c1', '一')]);
    stubStorage(stored, {});
    expect(
      await loadSubmissionParagraphs({ bookId: 'book-1', chapterId: 'cX', wantedIds: new Set() }),
    ).toEqual({ book: stored, paragraphs: [], issue: 'CHAPTER_NOT_FOUND' });
  });

  it('有章节 ID：只读这一章的全部段落', async () => {
    const paragraphs = [paragraph('p1', '一'), paragraph('p2', '二')];
    const stored = book([chapter('c1', '一'), chapter('c2', '二')]);
    const load = stubStorage(stored, { c1: paragraphs });
    const result = await loadSubmissionParagraphs({
      bookId: 'book-1',
      chapterId: 'c1',
      wantedIds: new Set(['p2']),
    });
    expect(result).toEqual({ book: stored, paragraphs });
    expect(load).toHaveBeenCalledTimes(1);
  });

  it('章节正文已在内存里时不再读取；没有正文时为空', async () => {
    const inMemory = [paragraph('p1', '一')];
    const stored = book([chapter('c1', '一', inMemory), chapter('c2', '二')]);
    const load = stubStorage(stored, {});
    expect(
      (await loadSubmissionParagraphs({ bookId: 'book-1', chapterId: 'c1', wantedIds: new Set() }))
        .paragraphs,
    ).toBe(inMemory);
    expect(load).not.toHaveBeenCalled();
    expect(
      (await loadSubmissionParagraphs({ bookId: 'book-1', chapterId: 'c2', wantedIds: new Set() }))
        .paragraphs,
    ).toEqual([]);
  });

  it('没有章节 ID：遍历全书找要的段落，找齐即停，并报出全书章节数', async () => {
    const stored = book([chapter('c1', '一'), chapter('c2', '二'), chapter('c3', '三')]);
    const load = stubStorage(stored, {
      c1: [paragraph('p1', '一'), paragraph('p2', '二')],
      c2: [paragraph('p3', '三')],
      c3: [paragraph('p4', '四')],
    });
    const result = await loadSubmissionParagraphs({
      bookId: 'book-1',
      chapterId: undefined,
      wantedIds: new Set(['p2', 'p3']),
    });
    expect(result.paragraphs.map((item) => item.id)).toEqual(['p2', 'p3']);
    expect(result.scannedChapterCount).toBe(3);
    expect(result.issue).toBeUndefined();
    expect(load).toHaveBeenCalledTimes(2);
  });
});

describe('基底 · 翻译任务进入复核前的完整性检查', () => {
  const base = { bookId: 'book-1', chapterId: 'c1', language: 'zh-CN' as const, checkTitle: true };

  it('书或章节取不到时不拦', async () => {
    stubStorage(undefined, {});
    expect(await findTranslationReviewBlocker(base)).toBeNull();
    stubStorage(book([chapter('c2', untranslatedTitle)]), {});
    expect(await findTranslationReviewBlocker(base)).toBeNull();
  });

  it('首块要求章节标题已有译文；非首块不看标题', async () => {
    stubStorage(book([chapter('c1', untranslatedTitle)]), {});
    expect(await findTranslationReviewBlocker(base)).toEqual({ reason: 'TITLE_UNTRANSLATED' });
    expect(await findTranslationReviewBlocker({ ...base, checkTitle: false })).toBeNull();
  });

  it('标题原文为空时算已处理', async () => {
    stubStorage(book([chapter('c1', { original: '  ' })]), {});
    expect(await findTranslationReviewBlocker(base)).toBeNull();
  });

  it('分块：本块里非空且没提交的段落拦下，空段落不算', async () => {
    stubStorage(book([chapter('c1', translatedTitle)]), {
      c1: [paragraph('p1', '一'), paragraph('p2', '  '), paragraph('p3', '三')],
    });
    const chunk = { paragraphIds: ['p1', 'p2', 'p3'], allowedParagraphIds: new Set(['p1']) };
    expect(
      await findTranslationReviewBlocker({
        ...base,
        submitted: new Map([['p1', '译']]),
        chunk,
      }),
    ).toEqual({ reason: 'CHUNK_PARAGRAPHS_MISSING', ids: ['p3'] });
    expect(
      await findTranslationReviewBlocker({
        ...base,
        submitted: new Map([
          ['p1', '译'],
          ['p3', '译'],
        ]),
        chunk,
      }),
    ).toBeNull();
  });

  it('分块：章节还没有正文记录时按段落 ID 保守判断', async () => {
    stubStorage(book([chapter('c1', translatedTitle)]), {});
    expect(
      await findTranslationReviewBlocker({
        ...base,
        submitted: new Map([['p1', '译']]),
        chunk: { paragraphIds: ['p1', 'p2'], allowedParagraphIds: new Set(['p1', 'p2']) },
      }),
    ).toEqual({ reason: 'CHUNK_PARAGRAPHS_UNSUBMITTED', ids: ['p2'] });
  });

  it('没有提交记录时看存储里的译文：分块只看本块，全章看整章', async () => {
    stubStorage(book([chapter('c1', translatedTitle)]), {
      c1: [paragraph('p1', '一', '译'), paragraph('p2', '二'), paragraph('p3', '')],
    });
    expect(await findTranslationReviewBlocker(base)).toEqual({
      reason: 'PARAGRAPHS_UNTRANSLATED',
      scope: 'chapter',
      ids: ['p2'],
    });
    expect(
      await findTranslationReviewBlocker({
        ...base,
        chunk: { paragraphIds: ['p1'], allowedParagraphIds: new Set(['p1']) },
      }),
    ).toBeNull();
    expect(
      await findTranslationReviewBlocker({
        ...base,
        chunk: { paragraphIds: ['p2'], allowedParagraphIds: new Set(['p2']) },
      }),
    ).toEqual({ reason: 'PARAGRAPHS_UNTRANSLATED', scope: 'chunk', ids: ['p2'] });
  });

  it('全章（没有分块）即使有提交记录也再看存储里的译文', async () => {
    stubStorage(book([chapter('c1', translatedTitle)]), { c1: [paragraph('p1', '一')] });
    expect(
      await findTranslationReviewBlocker({ ...base, submitted: new Map([['p1', '译']]) }),
    ).toEqual({ reason: 'PARAGRAPHS_UNTRANSLATED', scope: 'chapter', ids: ['p1'] });
  });
});

describe('基底 · 章节第一个非空段落', () => {
  it('跳过空段落与只有空白的段落，取存储里第一个有文字的', async () => {
    stubStorage(undefined, {
      c1: [paragraph('p1', ''), paragraph('p2', '  '), paragraph('p3', '三')],
    });
    expect(await findFirstNonEmptyParagraphId('c1')).toBe('p3');
  });

  it('章节没有正文记录或全是空段落时为 undefined', async () => {
    stubStorage(undefined, { c1: [paragraph('p1', '')] });
    expect(await findFirstNonEmptyParagraphId('c1')).toBeUndefined();
    expect(await findFirstNonEmptyParagraphId('missing')).toBeUndefined();
  });
});

describe('基底 · 存储里这些段落现在选用的译文', () => {
  const request = {
    bookId: 'book-1',
    chapterId: 'c1',
    paragraphIds: ['p1', 'p2', 'p9'],
    language: 'zh-CN' as const,
  };

  it('只给有选用译文的段落；没有译文、不在这一章的段落不出现', async () => {
    stubStorage(book([chapter('c1', '一')]), {
      c1: [paragraph('p1', '一', '译一'), paragraph('p2', '二'), paragraph('p3', '三', '译三')],
    });
    expect(await loadStoredTranslations(request)).toEqual(new Map([['p1', '译一']]));
  });

  it('按目标语言取：别的语言的译文不算', async () => {
    stubStorage(book([chapter('c1', '一')]), { c1: [paragraph('p1', '一', '译一')] });
    expect(await loadStoredTranslations({ ...request, language: 'en-US' })).toEqual(new Map());
  });

  it('章节正文已随书读到时直接用，不再读一次', async () => {
    const load = stubStorage(book([chapter('c1', '一', [paragraph('p1', '一', '译一')])]), {});
    expect(await loadStoredTranslations(request)).toEqual(new Map([['p1', '译一']]));
    expect(load).not.toHaveBeenCalled();
  });

  it('书、章节或正文取不到时为 null（无从判断）', async () => {
    stubStorage(undefined, {});
    expect(await loadStoredTranslations(request)).toBeNull();
    stubStorage(book([chapter('other', '一')]), {});
    expect(await loadStoredTranslations(request)).toBeNull();
    stubStorage(book([chapter('c1', '一')]), {});
    expect(await loadStoredTranslations(request)).toBeNull();
  });
});
