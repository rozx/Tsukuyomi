import './setup';
import { beforeEach, describe, expect, it } from 'vitest';
import type { Chapter, Novel, Paragraph } from 'src/models/novel';
import { loadStoredBook } from 'src/services/agent-base/library/book-access';
import {
  appPagePath,
  openBookView,
  resolveNavigationTarget,
} from 'src/services/agent-base/app/navigation';
import { useBookDetailsStore } from 'src/stores/book-details';
import { useBooksStore } from 'src/stores/books';
import { useContextStore } from 'src/stores/context';

/**
 * 导航：在一本书里确定要去的章节与段落只在基底写一次。外部 Agent 的 navigate_to 再让界面
 * 打开它（openBookView），站内的 navigate_to_chapter / navigate_to_paragraph 则发出导航动作。
 */

const now = new Date(0);
const BOOK_ID = 'navigation-book';

function paragraph(id: string, text: string): Paragraph {
  return { id, text, selectedTranslationId: '', translations: [] };
}

function chapter(id: string, original: string, content: Paragraph[]): Chapter {
  return {
    id,
    title: { original, translation: { id: `t-${id}`, translation: '', aiModelId: '' } },
    content,
    contentLoaded: true,
    createdAt: now,
    lastEdited: now,
  };
}

function testBook(): Novel {
  return {
    id: BOOK_ID,
    title: '导航测试',
    targetLanguage: 'zh-CN',
    createdAt: now,
    lastEdited: now,
    volumes: [
      {
        id: 'v1',
        title: { original: '第一卷', translation: { id: 't-v1', translation: '', aiModelId: '' } },
        chapters: [
          chapter('c1', '第1話', [paragraph('c1-p0', '一'), paragraph('c1-p1', '二')]),
          chapter('c2', '第2話', [paragraph('c2-p0', '三')]),
        ],
      },
    ],
  };
}

describe('基底 · 导航目标', () => {
  beforeEach(async () => {
    await useBooksStore().addBook(testBook());
  });

  it('只去书：不需要章节与段落', async () => {
    const book = useBooksStore().getBookById(BOOK_ID)!;
    expect(await resolveNavigationTarget(book, {})).toEqual({ ok: true });
  });

  it('按章节 ID 找到章节；找不到是 CHAPTER_NOT_FOUND', async () => {
    const book = useBooksStore().getBookById(BOOK_ID)!;
    const found = await resolveNavigationTarget(book, { chapterId: 'c2' });
    expect(found.ok && found.chapter?.id).toBe('c2');
    expect(await resolveNavigationTarget(book, { chapterId: 'missing' })).toEqual({
      ok: false,
      reason: 'CHAPTER_NOT_FOUND',
    });
  });

  it('给了章节与段落：段落必须在这一章里，否则是 PARAGRAPH_NOT_FOUND', async () => {
    const book = useBooksStore().getBookById(BOOK_ID)!;
    const found = await resolveNavigationTarget(book, { chapterId: 'c1', paragraphId: 'c1-p1' });
    expect(found).toMatchObject({ ok: true, paragraphId: 'c1-p1' });
    expect(found.ok && found.chapter?.id).toBe('c1');
    // 段落在别的章节里也算找不到
    expect(await resolveNavigationTarget(book, { chapterId: 'c1', paragraphId: 'c2-p0' })).toEqual({
      ok: false,
      reason: 'PARAGRAPH_NOT_FOUND',
    });
    // 章节先于段落判断
    expect(
      await resolveNavigationTarget(book, { chapterId: 'missing', paragraphId: 'c1-p1' }),
    ).toEqual({ ok: false, reason: 'CHAPTER_NOT_FOUND' });
  });

  it('只给段落：在整本书里找它所在的章节（正文没有载入时从存储读取）', async () => {
    const stored = (await loadStoredBook(BOOK_ID))!;
    const found = await resolveNavigationTarget(stored, { paragraphId: 'c2-p0' });
    expect(found).toMatchObject({ ok: true, paragraphId: 'c2-p0' });
    expect(found.ok && found.chapter?.id).toBe('c2');
    expect(await resolveNavigationTarget(stored, { paragraphId: 'missing' })).toEqual({
      ok: false,
      reason: 'PARAGRAPH_NOT_FOUND',
    });
  });
});

describe('基底 · 让界面打开导航目标', () => {
  beforeEach(() => {
    useContextStore().setCurrentBook(null);
    useBookDetailsStore().clearPendingParagraphNavigation();
  });

  it('首页与书库的路径', () => {
    expect(appPagePath('home')).toBe('/');
    expect(appPagePath('books')).toBe('/books');
  });

  it('打开书：记下当前书，清掉残留的段落定位，返回书的路径', () => {
    useBookDetailsStore().requestParagraphNavigation({
      bookId: BOOK_ID,
      chapterId: 'c1',
      paragraphId: 'c1-p0',
    });
    expect(openBookView({ bookId: BOOK_ID })).toBe(`/books/${BOOK_ID}`);
    expect(useContextStore().currentBookId).toBe(BOOK_ID);
    expect(useContextStore().currentChapterId).toBeNull();
    expect(useBookDetailsStore().pendingParagraphTarget).toBeNull();
  });

  it('打开章节：选中这一章，不留段落定位', () => {
    useBookDetailsStore().requestParagraphNavigation({
      bookId: BOOK_ID,
      chapterId: 'c1',
      paragraphId: 'c1-p0',
    });
    expect(openBookView({ bookId: BOOK_ID, chapterId: 'c2' })).toBe(`/books/${BOOK_ID}`);
    expect(useBookDetailsStore().getSelectedChapter(BOOK_ID)).toBe('c2');
    expect(useBookDetailsStore().pendingParagraphTarget).toBeNull();
    expect(useContextStore().currentChapterId).toBe('c2');
    expect(useContextStore().selectedParagraphId).toBeNull();
  });

  it('打开段落：选中章节并请求定位到该段落，上下文里记下选中的段落', () => {
    openBookView({ bookId: BOOK_ID, chapterId: 'c1', paragraphId: 'c1-p1' });
    expect(useBookDetailsStore().getSelectedChapter(BOOK_ID)).toBe('c1');
    expect(useBookDetailsStore().pendingParagraphTarget).toEqual({
      bookId: BOOK_ID,
      chapterId: 'c1',
      paragraphId: 'c1-p1',
    });
    expect(useContextStore().currentBookId).toBe(BOOK_ID);
    expect(useContextStore().currentChapterId).toBe('c1');
    expect(useContextStore().selectedParagraphId).toBe('c1-p1');
  });
});
