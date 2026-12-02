import './setup';
import { createPinia, setActivePinia } from 'pinia';
import { beforeEach, describe, expect, it } from 'vitest';
import type { Chapter, Novel, Paragraph, Volume } from 'src/models/novel';
import {
  locateParagraph,
  locateParagraphHits,
  measureParagraphPosition,
  readParagraphNeighbours,
} from 'src/services/agent-base/chapters/paragraphs';
import { BookService } from 'src/services/book-service';
import { useBooksStore } from 'src/stores/books';

/**
 * 段落的定位（在哪一卷哪一章第几段）、在章节里的位置与前后的段落只在基底写一次，
 * 站内工具（get_paragraph_position、get_paragraph_info、get_previous_paragraphs 等）经由这里。
 */

const BOOK_ID = 'book-paragraphs-1';
const now = new Date(0);

function paragraph(id: string, text: string): Paragraph {
  return { id, text, selectedTranslationId: '', translations: [] };
}

function chapter(id: string, content: Paragraph[]): Chapter {
  return {
    id,
    title: { original: id, translation: { id: `t-${id}`, translation: '', aiModelId: '' } },
    content,
    contentLoaded: true,
    createdAt: now,
    lastEdited: now,
  };
}

function volume(id: string, chapters: Chapter[]): Volume {
  return {
    id,
    title: { original: id, translation: { id: `t-${id}`, translation: '', aiModelId: '' } },
    chapters,
  };
}

function createBook(): Novel {
  return {
    id: BOOK_ID,
    title: '段落测试书',
    targetLanguage: 'zh-CN',
    createdAt: now,
    lastEdited: now,
    volumes: [
      volume('v1', [
        chapter('c1', [paragraph('p1', '一'), paragraph('p2', '……'), paragraph('p3', '三')]),
        chapter('c2', [paragraph('p4', '四'), paragraph('p5', '')]),
      ]),
      volume('v2', [chapter('c3', [paragraph('p6', '六'), paragraph('p7', '七')])]),
    ],
  };
}

/** 换一个新的书库再载入：章节只有元数据，正文留在存储里 */
async function reopenLibrary(): Promise<void> {
  setActivePinia(createPinia());
  await useBooksStore().loadBooks();
}

const ids = (results: ReadonlyArray<{ paragraph: Paragraph }>) =>
  results.map((item) => item.paragraph.id);

describe('基底 · 段落的定位与前后文', () => {
  beforeEach(async () => {
    await useBooksStore().loadBooks();
    await useBooksStore().addBook(createBook());
  });

  describe('定位段落', () => {
    it('给出段落及其所在的章、卷与各级序号（从 0 开始）', async () => {
      const found = await locateParagraph(BOOK_ID, 'p6');
      if (!found.ok) throw new Error(found.code);
      expect(found.book.id).toBe(BOOK_ID);
      expect(found.location).toMatchObject({
        paragraph: { id: 'p6', text: '六' },
        paragraphIndex: 0,
        chapter: { id: 'c3' },
        chapterIndex: 0,
        volume: { id: 'v2' },
        volumeIndex: 1,
      });
    });

    it('书库里的章节没有加载正文时从存储读取', async () => {
      await reopenLibrary();
      const libraryChapter = useBooksStore().getBookById(BOOK_ID)!.volumes![0]!.chapters![1]!;
      expect(libraryChapter.content).toBeUndefined();
      const found = await locateParagraph(BOOK_ID, 'p4');
      expect(found).toMatchObject({
        ok: true,
        location: { paragraph: { id: 'p4' }, chapter: { id: 'c2' }, paragraphIndex: 0 },
      });
    });

    it('书不在书库里、段落不存在时只给原因', async () => {
      expect(await locateParagraph('missing-book', 'p1')).toEqual({
        ok: false,
        code: 'BOOK_NOT_FOUND',
      });
      expect(await locateParagraph(BOOK_ID, 'missing')).toEqual({
        ok: false,
        code: 'PARAGRAPH_NOT_FOUND',
      });
    });
  });

  describe('在章节里的位置', () => {
    it('序号从 1 开始，附带章节的段落总数与读到的百分比', async () => {
      const found = await locateParagraph(BOOK_ID, 'p2');
      if (!found.ok) throw new Error(found.code);
      expect(measureParagraphPosition(found.location)).toEqual({
        number: 2,
        total: 3,
        progressPercentage: 67,
      });
    });

    it('章节没有已加载的正文时总数与百分比为 0', () => {
      const empty = { ...chapter('c', []), content: undefined } as unknown as Chapter;
      expect(
        measureParagraphPosition({
          paragraph: paragraph('p', '一'),
          paragraphIndex: 0,
          chapter: empty,
          chapterIndex: 0,
          volume: volume('v', [empty]),
          volumeIndex: 0,
        }),
      ).toEqual({ number: 1, total: 0, progressPercentage: 0 });
    });
  });

  describe('前后的段落', () => {
    const libraryBook = () => useBooksStore().getBookById(BOOK_ID)!;

    it('前面的段落：由近到远，跨章跨卷；空段落不占名额，只有符号的段落占名额但不返回', async () => {
      // p6 往前数 3 段：p5 为空跳过，取到 p4、p3、p2，其中 p2 只有符号
      expect(ids(await readParagraphNeighbours(libraryBook(), 'p6', 'previous', 3))).toEqual([
        'p4',
        'p3',
      ]);
      expect(ids(await readParagraphNeighbours(libraryBook(), 'p6', 'previous', 4))).toEqual([
        'p4',
        'p3',
        'p1',
      ]);
    });

    it('后面的段落：由近到远，跨章跨卷', async () => {
      expect(ids(await readParagraphNeighbours(libraryBook(), 'p3', 'next', 2))).toEqual([
        'p4',
        'p6',
      ]);
      expect(ids(await readParagraphNeighbours(libraryBook(), 'p6', 'next', 5))).toEqual(['p7']);
    });

    it('每一段都带着所在的章与卷', async () => {
      const [first] = await readParagraphNeighbours(libraryBook(), 'p4', 'previous', 1);
      expect(first).toMatchObject({
        paragraph: { id: 'p3' },
        paragraphIndex: 2,
        chapter: { id: 'c1' },
        volume: { id: 'v1' },
      });
    });

    it('没有前后文、段落不存在时为空', async () => {
      expect(await readParagraphNeighbours(libraryBook(), 'p1', 'previous', 3)).toEqual([]);
      expect(await readParagraphNeighbours(libraryBook(), 'p7', 'next', 3)).toEqual([]);
      expect(await readParagraphNeighbours(libraryBook(), 'missing', 'next', 3)).toEqual([]);
    });

    it('书库里的章节没有加载正文时从存储读取', async () => {
      await reopenLibrary();
      expect(libraryBook().volumes![0]!.chapters![0]!.content).toBeUndefined();
      expect(ids(await readParagraphNeighbours(libraryBook(), 'p4', 'previous', 1))).toEqual([
        'p3',
      ]);
    });
  });

  describe('给搜索命中补上卷章位置', () => {
    it('按命中的章节补上卷与各级序号，段落序号沿用命中的', async () => {
      const book = (await BookService.getBookById(BOOK_ID, true))!;
      const c3 = book.volumes![1]!.chapters![0]!;
      const c2 = book.volumes![0]!.chapters![1]!;
      const located = locateParagraphHits(book, [
        { chapter: c3, index: 1, paragraph: c3.content![1]!, translation: '' },
        { chapter: c2, index: 0, paragraph: c2.content![0]!, translation: '' },
      ]);
      expect(located).toEqual([
        {
          paragraph: c3.content![1],
          paragraphIndex: 1,
          chapter: c3,
          chapterIndex: 0,
          volume: book.volumes![1],
          volumeIndex: 1,
        },
        {
          paragraph: c2.content![0],
          paragraphIndex: 0,
          chapter: c2,
          chapterIndex: 1,
          volume: book.volumes![0],
          volumeIndex: 0,
        },
      ]);
    });

    it('章节不在这本书里的命中丢弃', () => {
      const stray = chapter('stray', [paragraph('px', '外')]);
      expect(
        locateParagraphHits(createBook(), [
          { chapter: stray, index: 0, paragraph: stray.content![0]!, translation: '' },
        ]),
      ).toEqual([]);
    });
  });
});
