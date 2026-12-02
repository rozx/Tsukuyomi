import './setup';
import { beforeEach, describe, expect, it } from 'vitest';
import type { Chapter, Novel, Paragraph } from 'src/models/novel';
import {
  countChaptersInVolumes,
  formatTitle,
  normalizeTextList,
  planBookDetailsUpdate,
  planBookInfoUpdate,
  restoreBookDetails,
  saveBookDetails,
  saveBookInfo,
  saveBookTranslationSettings,
  saveChapterDetails,
  setBookStarred,
  undoTitleEdit,
  updateChapterTitle,
  updateVolumeTitle,
} from 'src/services/agent-base/library/book-info';
import { MIN_TASK_CHUNK_SIZE } from 'src/services/agent-base/chunk/chunk-formatter';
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

describe('基底 · 界面的书籍表单（书名、来源网址、封面、清空卷章）与收藏', () => {
  beforeEach(async () => {
    await useBooksStore().loadBooks();
  });

  it('书名去掉首尾空白；空书名不合格', () => {
    expect(planBookDetailsUpdate({ title: ' 新书名 ' })).toEqual({
      ok: true,
      fields: ['title'],
      updates: { title: '新书名' },
    });
    expect(planBookDetailsUpdate({ title: '   ' })).toEqual({
      ok: false,
      reason: 'TITLE_REQUIRED',
    });
  });

  it('来源网址去掉空项与重复项，只接受 http / https；空列表表示清除', () => {
    expect(
      planBookDetailsUpdate({ webUrl: [' https://a.example/1 ', '', 'https://a.example/1'] }),
    ).toEqual({ ok: true, fields: ['webUrl'], updates: { webUrl: ['https://a.example/1'] } });
    expect(planBookDetailsUpdate({ webUrl: [] })).toEqual({
      ok: true,
      fields: ['webUrl'],
      updates: { webUrl: undefined },
    });
    expect(planBookDetailsUpdate({ webUrl: ['javascript:alert(1)'] })).toEqual({
      ok: false,
      reason: 'INVALID_WEB_URL',
    });
  });

  it('作者、简介、标签、别名沿用书籍信息的规则；没有给的字段不出现', () => {
    const plan = planBookDetailsUpdate({
      title: '书',
      author: ' 作者 ',
      tags: ['奇幻', ' 奇幻 ', ''],
      alternateTitles: [],
      cover: null,
      removeAllChapters: true,
    });
    expect(plan).toEqual({
      ok: true,
      fields: ['title', 'cover', 'volumes', 'author', 'tags', 'alternateTitles'],
      updates: {
        title: '书',
        cover: undefined,
        volumes: [],
        author: '作者',
        tags: ['奇幻'],
        alternateTitles: undefined,
      },
    });
    expect(planBookDetailsUpdate({})).toEqual({ ok: true, fields: [], updates: {} });
  });

  it('写入只改给出的字段，并带回这些字段改之前的值；撤销只恢复这些字段', async () => {
    const book = testBook({ cover: { url: 'https://example.com/old.png' } });
    await useBooksStore().addBook(book);
    const plan = planBookDetailsUpdate({ title: ' 新书名 ', tags: ['新'], cover: null });
    if (!plan.ok) throw new Error('应当合格');
    const { previous, book: updated } = await saveBookDetails(book, plan);
    expect(updated).toMatchObject({ title: '新书名', tags: ['新'], author: '旧作者' });
    expect(updated.cover).toBeUndefined();
    expect(previous).toEqual({
      title: '星之旅人',
      tags: ['旧标签'],
      cover: { url: 'https://example.com/old.png' },
    });

    // 保存之后别的流程改了简介：撤销不回滚它
    await useBooksStore().updateBook(book.id, { description: '后来的简介' });
    await restoreBookDetails(book.id, previous);
    expect(useBooksStore().getBookById(book.id)).toMatchObject({
      title: '星之旅人',
      tags: ['旧标签'],
      cover: { url: 'https://example.com/old.png' },
      description: '后来的简介',
    });
  });

  it('清空卷章：撤销时恢复原来的卷章结构；没有要改的字段时不写入', async () => {
    const book = testBook({ id: 'book-info-clear' });
    await useBooksStore().addBook(book);
    const plan = planBookDetailsUpdate({ removeAllChapters: true });
    if (!plan.ok) throw new Error('应当合格');
    const { previous } = await saveBookDetails(book, plan);
    expect(useBooksStore().getBookById(book.id)?.volumes).toEqual([]);
    await restoreBookDetails(book.id, previous);
    expect(
      useBooksStore()
        .getBookById(book.id)
        ?.volumes?.flatMap((vol) => (vol.chapters ?? []).map((ch) => ch.id)),
    ).toEqual(['c1', 'c2']);

    const empty = planBookDetailsUpdate({});
    if (!empty.ok) throw new Error('应当合格');
    const before = useBooksStore().getBookById(book.id)?.lastEdited;
    expect((await saveBookDetails(book, empty)).previous).toEqual({});
    expect(useBooksStore().getBookById(book.id)?.lastEdited).toEqual(before);
  });

  it('收藏与取消收藏；书不在书库里时不写入', async () => {
    const book = testBook({ id: 'book-info-star' });
    await useBooksStore().addBook(book);
    expect(await setBookStarred(book.id, true)).toBe(true);
    expect(useBooksStore().getBookById(book.id)?.starred).toBe(true);
    expect(await setBookStarred(book.id, false)).toBe(true);
    expect(useBooksStore().getBookById(book.id)?.starred).toBe(false);
    expect(await setBookStarred('no-such-book', true)).toBe(false);
  });
});

describe('基底 · 界面的卷标题与章节表单（标题、来源网址、章节指令、换卷）', () => {
  const BOOK_ID = 'book-info-titles';
  const libraryBook = () => useBooksStore().getBookById(BOOK_ID)!;
  const volumeOf = (chapterId: string) =>
    libraryBook().volumes!.find((vol) => (vol.chapters ?? []).some((ch) => ch.id === chapterId))!
      .id;

  beforeEach(async () => {
    await useBooksStore().loadBooks();
    const book = testBook({ id: BOOK_ID });
    book.volumes!.push({
      id: 'v2',
      title: { original: '第二卷', translation: { id: 't-v2', translation: '', aiModelId: '' } },
      chapters: [],
    });
    await useBooksStore().addBook(book);
  });

  it('改卷标题：原文与译文去掉首尾空白，译文写进目标语言', async () => {
    const volume = libraryBook().volumes![0]!;
    const result = await updateVolumeTitle(BOOK_ID, volume, 'zh-CN', {
      original: ' 第一卷 ',
      translation: ' 卷一 ',
    });
    expect(result.ok).toBe(true);
    expect(formatTitle(libraryBook().volumes![0]!.title, 'zh-CN')).toEqual({
      original: '第一卷',
      translation: '卷一',
    });
  });

  it('改卷标题：原文不能为空；撤销时改回原来的译文', async () => {
    const volume = libraryBook().volumes![0]!;
    expect(await updateVolumeTitle(BOOK_ID, volume, 'zh-CN', { original: '  ' })).toEqual({
      ok: false,
      reason: 'TITLE_REQUIRED',
    });
    const result = await updateVolumeTitle(BOOK_ID, volume, 'zh-CN', { translation: '卷一' });
    if (!result.ok) throw new Error(result.reason);
    await undoTitleEdit(BOOK_ID, 'zh-CN', result.undo);
    expect(formatTitle(libraryBook().volumes![0]!.title, 'zh-CN')).toEqual({
      original: '第一卷',
      translation: '',
    });
  });

  it('改了原文之后撤销：原文与原先各语言的译文一起恢复', async () => {
    const chapterBefore = storedChapter(BOOK_ID, 'c1');
    const result = await saveChapterDetails(BOOK_ID, chapterBefore, 'zh-CN', {
      original: '第一話（改）',
      translation: '第一话（改）',
    });
    if (!result.ok) throw new Error(result.reason);
    expect(formatTitle(storedChapter(BOOK_ID, 'c1').title, 'zh-CN')).toEqual({
      original: '第一話（改）',
      translation: '第一话（改）',
    });
    await undoTitleEdit(BOOK_ID, 'zh-CN', result.undo);
    expect(formatTitle(storedChapter(BOOK_ID, 'c1').title, 'zh-CN')).toEqual({
      original: '第1話',
      translation: '第1话',
    });
  });

  it('章节表单：来源网址与章节指令去掉首尾空白，空的清除；只写给出的字段', async () => {
    await useBooksStore().updateBook(BOOK_ID, {
      volumes: libraryBook().volumes!.map((vol) => ({
        ...vol,
        chapters: (vol.chapters ?? []).map((ch) =>
          ch.id === 'c1' ? { ...ch, polishInstructions: '旧润色指令', webUrl: 'https://a/1' } : ch,
        ),
      })),
    });
    const result = await saveChapterDetails(BOOK_ID, storedChapter(BOOK_ID, 'c1'), 'zh-CN', {
      webUrl: ' https://example.com/c1 ',
      instructions: { translation: ' 保留敬语 ', polish: '  ' },
    });
    if (!result.ok) throw new Error(result.reason);
    expect(result.moved).toBe(false);
    const saved = storedChapter(BOOK_ID, 'c1');
    expect(saved.webUrl).toBe('https://example.com/c1');
    expect(saved.translationInstructions).toBe('保留敬语');
    expect(saved.polishInstructions).toBeUndefined();
    expect(saved.proofreadingInstructions).toBeUndefined();
    // 没有给标题时标题不动
    expect(formatTitle(saved.title, 'zh-CN')).toEqual({ original: '第1話', translation: '第1话' });

    await undoTitleEdit(BOOK_ID, 'zh-CN', result.undo);
    const reverted = storedChapter(BOOK_ID, 'c1');
    expect(reverted.webUrl).toBe('https://a/1');
    expect(reverted.polishInstructions).toBe('旧润色指令');
    expect(reverted.translationInstructions).toBeUndefined();
  });

  it('章节表单：换到另一卷时放在卷尾，撤销时回到原来的卷', async () => {
    const result = await saveChapterDetails(BOOK_ID, storedChapter(BOOK_ID, 'c1'), 'zh-CN', {
      translation: '第一话',
      targetVolumeId: 'v2',
    });
    if (!result.ok) throw new Error(result.reason);
    expect(result.moved).toBe(true);
    expect(volumeOf('c1')).toBe('v2');
    await undoTitleEdit(BOOK_ID, 'zh-CN', result.undo);
    expect(volumeOf('c1')).toBe('v1');
    expect(formatTitle(storedChapter(BOOK_ID, 'c1').title, 'zh-CN').translation).toBe('第1话');

    // 目标卷就是现在的卷：不算移动
    const same = await saveChapterDetails(BOOK_ID, storedChapter(BOOK_ID, 'c1'), 'zh-CN', {
      translation: '第一话',
      targetVolumeId: 'v1',
    });
    expect(same).toMatchObject({ ok: true, moved: false });
  });

  it('章节表单：标题为空、来源网址不是 http(s)、目标卷不存在时不写入，按这个顺序报出原因', async () => {
    const target = storedChapter(BOOK_ID, 'c1');
    expect(
      await saveChapterDetails(BOOK_ID, target, 'zh-CN', {
        original: ' ',
        webUrl: 'ftp://x',
        targetVolumeId: 'nope',
      }),
    ).toEqual({ ok: false, reason: 'TITLE_REQUIRED' });
    expect(
      await saveChapterDetails(BOOK_ID, target, 'zh-CN', {
        webUrl: 'ftp://x',
        targetVolumeId: 'nope',
      }),
    ).toEqual({ ok: false, reason: 'INVALID_WEB_URL' });
    expect(await saveChapterDetails(BOOK_ID, target, 'zh-CN', { targetVolumeId: 'nope' })).toEqual({
      ok: false,
      reason: 'VOLUME_NOT_FOUND',
    });
    expect(storedChapter(BOOK_ID, 'c1').webUrl).toBeUndefined();
    expect(volumeOf('c1')).toBe('v1');
  });

  it('表单打开之后标题被别处改过：按打开时读到的原文核对，写入被拒绝', async () => {
    const opened = storedChapter(BOOK_ID, 'c1');
    await updateChapterTitle(BOOK_ID, opened, 'zh-CN', { original: '别处改的标题' });
    await expect(
      saveChapterDetails(
        BOOK_ID,
        storedChapter(BOOK_ID, 'c1'),
        'zh-CN',
        { translation: '译' },
        { expectedOriginal: '第1話' },
      ),
    ).rejects.toThrow('TITLE_SOURCE_CHANGED');
  });

  it('改章节标题译文时可以指定要核对的原文（翻译开始时读到的标题）', async () => {
    const target = storedChapter(BOOK_ID, 'c2');
    await expect(
      updateChapterTitle(
        BOOK_ID,
        target,
        'zh-CN',
        { translation: '第二话' },
        { expectedOriginal: '翻译开始时的标题' },
      ),
    ).rejects.toThrow('TITLE_SOURCE_CHANGED');
    await updateChapterTitle(
      BOOK_ID,
      target,
      'zh-CN',
      { translation: '第二话' },
      { expectedOriginal: '第2話', aiModelId: 'model-x' },
    );
    expect(formatTitle(storedChapter(BOOK_ID, 'c2').title, 'zh-CN').translation).toBe('第二话');
  });
});

describe('基底 · 书籍级的翻译设置（界面的翻译设置面板）', () => {
  const BOOK_ID = 'book-info-settings';
  const libraryBook = () => useBooksStore().getBookById(BOOK_ID)!;

  beforeEach(async () => {
    await useBooksStore().loadBooks();
    await useBooksStore().addBook(
      testBook({ id: BOOK_ID, skipAskUser: false, polishInstructions: '旧润色指令' }),
    );
  });

  it('只写给出的项，没有给的项保持原样', async () => {
    const result = await saveBookTranslationSettings(BOOK_ID, {
      skipAskUser: true,
      taskModelOverrides: { translation: 'model-a', proofreading: null },
    });
    expect(result).toEqual({ ok: true, changed: true });
    expect(libraryBook()).toMatchObject({
      skipAskUser: true,
      taskModelOverrides: { translation: 'model-a', proofreading: null },
      polishInstructions: '旧润色指令',
      targetLanguage: 'zh-CN',
    });
    expect(libraryBook().preserveIndents).toBeUndefined();
  });

  it('块大小越界时收敛到允许的范围；目标语言不是支持的语言时不写入', async () => {
    await saveBookTranslationSettings(BOOK_ID, { translationChunkSize: 1 });
    expect(libraryBook().translationChunkSize).toBe(MIN_TASK_CHUNK_SIZE);
    expect(
      await saveBookTranslationSettings(BOOK_ID, { targetLanguage: 'fr', skipAskUser: true }),
    ).toEqual({ ok: false, reason: 'INVALID_LOCALE' });
    expect(libraryBook().skipAskUser).toBe(false);
    expect(await saveBookTranslationSettings(BOOK_ID, { targetLanguage: 'en-US' })).toEqual({
      ok: true,
      changed: true,
    });
    expect(libraryBook().targetLanguage).toBe('en-US');
  });

  it('书籍级指令整体替换：去掉首尾空白，空的清除；没有给的任务不动', async () => {
    await saveBookTranslationSettings(BOOK_ID, {
      instructions: { translation: ' 保留敬语 ', polish: '' },
    });
    expect(libraryBook().translationInstructions).toBe('保留敬语');
    expect(libraryBook().polishInstructions).toBeUndefined();
    expect(libraryBook().proofreadingInstructions).toBeUndefined();
  });

  it('什么都没给时不写入；书不在书库里时报出原因', async () => {
    const before = libraryBook().lastEdited;
    expect(await saveBookTranslationSettings(BOOK_ID, {})).toEqual({ ok: true, changed: false });
    expect(libraryBook().lastEdited).toEqual(before);
    expect(await saveBookTranslationSettings('missing-book', { skipAskUser: true })).toEqual({
      ok: false,
      reason: 'BOOK_NOT_FOUND',
    });
  });
});
