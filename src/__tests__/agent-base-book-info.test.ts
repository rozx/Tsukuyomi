import './setup';
import { beforeEach, describe, expect, it } from 'vitest';
import type { Chapter, Novel, Paragraph } from 'src/models/novel';
import {
  countChaptersInVolumes,
  formatTitle,
  normalizeTextList,
  planBookInfoUpdate,
  saveBookInfo,
  updateChapterTitle,
} from 'src/services/agent-base/book-info';
import { getNameTranslation } from 'src/services/localization/selection';
import { useBooksStore } from 'src/stores/books';

/**
 * 书籍信息与标题：标题的呈现、书籍信息的规范化与写入、章节标题的修改只在基底写一次，
 * 站内工具（update_book_info、update_chapter_title 等）与外部 Agent 的同名工具共用。
 */

const now = new Date(0);

function paragraph(id: string, text: string): Paragraph {
  return { id, text, selectedTranslationId: '', translations: [] };
}

function chapter(id: string, original: string, translation = ''): Chapter {
  return {
    id,
    title: { original, translation: { id: `t-${id}`, translation, aiModelId: '' } },
    content: [paragraph(`${id}-p0`, '正文')],
    contentLoaded: true,
    createdAt: now,
    lastEdited: now,
  };
}

function testBook(overrides: Partial<Novel> = {}): Novel {
  return {
    id: 'book-info-test',
    title: '星之旅人',
    author: '旧作者',
    description: '旧简介',
    tags: ['旧标签'],
    targetLanguage: 'zh-CN',
    createdAt: now,
    lastEdited: now,
    volumes: [
      {
        id: 'v1',
        title: { original: '第一卷', translation: { id: 't-v1', translation: '', aiModelId: '' } },
        chapters: [chapter('c1', '第1話', '第1话'), chapter('c2', '第2話')],
      },
    ],
    ...overrides,
  };
}

const storedChapter = (bookId: string, chapterId: string): Chapter =>
  useBooksStore()
    .getBookById(bookId)!
    .volumes!.flatMap((vol) => vol.chapters ?? [])
    .find((ch) => ch.id === chapterId)!;

describe('基底 · 标题与章节数', () => {
  it('标题：给出原文与目标语言的译文；没有该语言的译文时为空字符串', () => {
    const title = chapter('c1', '第1話', '第1话').title;
    expect(formatTitle(title, 'zh-CN')).toEqual({ original: '第1話', translation: '第1话' });
    expect(formatTitle(title, 'en-US')).toEqual({ original: '第1話', translation: '' });
    expect(formatTitle(chapter('c2', '第2話').title, 'zh-CN')).toEqual({
      original: '第2話',
      translation: '',
    });
  });

  it('标题：旧数据里的字符串标题只有原文', () => {
    expect(formatTitle('旧标题' as unknown as Chapter['title'], 'zh-CN')).toEqual({
      original: '旧标题',
      translation: '',
    });
  });

  it('章节数：各卷章节数之和，没有卷或卷里没有章节时为 0', () => {
    expect(countChaptersInVolumes(testBook().volumes)).toBe(2);
    expect(countChaptersInVolumes(undefined)).toBe(0);
    expect(countChaptersInVolumes([{ id: 'v', title: '' as never }])).toBe(0);
  });
});

describe('基底 · 书籍信息的规范化', () => {
  it('列表：去掉首尾空白、空项、重复项与不是文字的项；不是数组时为空', () => {
    expect(normalizeTextList([' 奇幻 ', '', '冒险', '奇幻', 3, null, '  '])).toEqual([
      '奇幻',
      '冒险',
    ]);
    expect(normalizeTextList('奇幻')).toEqual([]);
    expect(normalizeTextList(undefined)).toEqual([]);
  });

  it('只包含给出的字段：文字去首尾空白，列表去空项与重复项', () => {
    const plan = planBookInfoUpdate({
      author: ' 新作者 ',
      tags: ['奇幻', ' 冒险 ', '', '奇幻'],
      alternateTitles: ['Star Traveler', 'Star Traveler '],
    });
    expect(plan.fields).toEqual(['author', 'tags', 'alternateTitles']);
    expect(plan.updates).toEqual({
      author: '新作者',
      tags: ['奇幻', '冒险'],
      alternateTitles: ['Star Traveler'],
    });
    expect('description' in plan.updates).toBe(false);
  });

  it('空字符串、只有空白的文字与空数组表示清除该字段', () => {
    const plan = planBookInfoUpdate({
      author: '   ',
      description: '',
      tags: [],
      alternateTitles: [' '],
    });
    expect(plan.fields).toEqual(['author', 'description', 'tags', 'alternateTitles']);
    expect(plan.updates).toEqual({
      author: undefined,
      description: undefined,
      tags: undefined,
      alternateTitles: undefined,
    });
  });

  it('类型不对的字段当作没有给出；什么都没给时 fields 为空', () => {
    const plan = planBookInfoUpdate({
      author: 12,
      description: null,
      tags: '奇幻',
      alternateTitles: undefined,
    });
    expect(plan.fields).toEqual([]);
    expect(plan.updates).toEqual({});
    expect(planBookInfoUpdate({}).fields).toEqual([]);
  });
});

describe('基底 · 书籍信息与章节标题的写入', () => {
  beforeEach(async () => {
    await useBooksStore().loadBooks();
  });

  it('写入书籍信息：只改给出的字段，返回更新后的书', async () => {
    const book = testBook();
    await useBooksStore().addBook(book);
    const { book: updated } = await saveBookInfo(
      book,
      planBookInfoUpdate({ author: ' 新作者 ', tags: [] }),
    );
    expect(updated).toMatchObject({ id: book.id, author: '新作者', description: '旧简介' });
    expect(updated.tags).toBeUndefined();
    expect(useBooksStore().getBookById(book.id)?.title).toBe('星之旅人');
  });

  it('写入时返回改之前的快照：四个字段里书上有值的都记下，数组是副本（供站内撤销）', async () => {
    const book = testBook({ alternateTitles: ['Star'] });
    await useBooksStore().addBook(book);
    const { previous } = await saveBookInfo(book, planBookInfoUpdate({ tags: ['新'] }));
    expect(previous).toEqual({
      author: '旧作者',
      description: '旧简介',
      tags: ['旧标签'],
      alternateTitles: ['Star'],
    });
    expect(previous.tags).not.toBe(book.tags);
    expect(useBooksStore().getBookById(book.id)?.tags).toEqual(['新']);

    // 书上没有值的字段不出现在快照里
    const bare = testBook({ id: 'book-info-bare' });
    delete bare.author;
    delete bare.tags;
    await useBooksStore().addBook(bare);
    const result = await saveBookInfo(bare, planBookInfoUpdate({ author: '作者' }));
    expect(result.previous).toEqual({ description: '旧简介' });
  });

  it('没有要改的字段时不写入', async () => {
    const book = testBook();
    await useBooksStore().addBook(book);
    const before = useBooksStore().getBookById(book.id)!.lastEdited;
    const { book: updated } = await saveBookInfo(book, planBookInfoUpdate({}));
    expect(updated.lastEdited).toEqual(before);
  });

  it('改章节标题的译文：写进目标语言、记下模型，返回改前改后的标题', async () => {
    const book = testBook();
    await useBooksStore().addBook(book);
    const result = await updateChapterTitle(
      book.id,
      storedChapter(book.id, 'c1'),
      'zh-CN',
      { translation: '  第一话 月光之夜 ' },
      { aiModelId: 'external:agent', expectedBookLanguage: 'zh-CN' },
    );
    expect(result.previous).toEqual({ original: '第1話', translation: '第1话' });
    expect(result.current).toEqual({ original: '第1話', translation: '第一话 月光之夜' });
    expect(result.chapter.id).toBe('c1');
    const title = storedChapter(book.id, 'c1').title;
    if (typeof title === 'string') throw new Error('标题应当是带译文的对象');
    expect(getNameTranslation(title, 'zh-CN')).toMatchObject({
      translation: '第一话 月光之夜',
      aiModelId: 'external:agent',
    });
  });

  it('可以同时改原文；没有给模型时不改动原有的模型记录', async () => {
    const book = testBook();
    await useBooksStore().addBook(book);
    const result = await updateChapterTitle(book.id, storedChapter(book.id, 'c2'), 'zh-CN', {
      original: ' 第二話 ',
      translation: '第二话',
    });
    expect(result.previous).toEqual({ original: '第2話', translation: '' });
    expect(result.current).toEqual({ original: '第二話', translation: '第二话' });
    expect(formatTitle(storedChapter(book.id, 'c2').title, 'zh-CN')).toEqual(result.current);
  });

  it('译文写入的是执行语言，不动其他语言的译文', async () => {
    const book = testBook();
    await useBooksStore().addBook(book);
    await updateChapterTitle(book.id, storedChapter(book.id, 'c1'), 'en-US', {
      translation: 'Episode 1',
    });
    const title = storedChapter(book.id, 'c1').title;
    expect(formatTitle(title, 'en-US').translation).toBe('Episode 1');
    expect(formatTitle(title, 'zh-CN').translation).toBe('第1话');
  });

  it('空译文清除该语言的译文', async () => {
    const book = testBook();
    await useBooksStore().addBook(book);
    const result = await updateChapterTitle(book.id, storedChapter(book.id, 'c1'), 'zh-CN', {
      translation: '  ',
    });
    expect(result.current).toEqual({ original: '第1話', translation: '' });
  });

  it('原文和译文都没给时不写入，改前改后相同', async () => {
    const book = testBook();
    await useBooksStore().addBook(book);
    const before = useBooksStore().getBookById(book.id)!.lastEdited;
    const result = await updateChapterTitle(book.id, storedChapter(book.id, 'c1'), 'zh-CN', {});
    expect(result.current).toEqual(result.previous);
    expect(useBooksStore().getBookById(book.id)!.lastEdited).toEqual(before);
  });

  it('keepChapterLoaded：改完标题后这一章的正文仍在书库里', async () => {
    const book = testBook();
    await useBooksStore().addBook(book);
    const result = await updateChapterTitle(
      book.id,
      storedChapter(book.id, 'c1'),
      'zh-CN',
      { translation: '第一话' },
      { keepChapterLoaded: true },
    );
    expect(result.chapter.content?.map((p) => p.id)).toEqual(['c1-p0']);
    expect(storedChapter(book.id, 'c1').content).toHaveLength(1);
  });
});
