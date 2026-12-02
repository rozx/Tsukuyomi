import './setup';
import { beforeEach, describe, expect, it } from 'vitest';
import type { Chapter, Novel, Paragraph } from 'src/models/novel';
import {
  findChapterInBook,
  loadChapterWithContent,
  refreshBookWithChapter,
} from 'src/services/agent-base/library/book-access';
import { ChapterContentService } from 'src/services/chapter-content-service';
import { useBooksStore } from 'src/stores/books';

/**
 * 读书里的章节与正文、写入之后刷新书库：工具与界面都用这几个函数。
 */

const BOOK_ID = 'book-access-test';
const now = new Date(0);

const paragraph = (id: string, text: string): Paragraph => ({
  id,
  text,
  selectedTranslationId: '',
  translations: [],
});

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

const book = (): Novel => ({
  id: BOOK_ID,
  title: '读取测试书',
  targetLanguage: 'zh-CN',
  createdAt: now,
  lastEdited: now,
  volumes: [
    {
      id: 'v1',
      title: 'v1',
      chapters: [chapter('a', [paragraph('a-p0', '甲')]), chapter('b', [paragraph('b-p0', '乙')])],
    },
  ],
});

describe('基底 · 带正文的章节与刷新书库', () => {
  beforeEach(async () => {
    await useBooksStore().loadBooks();
    await useBooksStore().addBook(book());
  });

  it('正文已在内存里时原样返回；不在时从存储读取，不改动传入的章节', async () => {
    const loaded = chapter('a', [paragraph('x', '内存里的正文')]);
    expect(await loadChapterWithContent(loaded)).toBe(loaded);

    const { content: _content, contentLoaded: _loaded, ...bare } = chapter('a', []);
    const result = await loadChapterWithContent(bare);
    expect(result.content?.map((item) => item.text)).toEqual(['甲']);
    expect(result.contentLoaded).toBe(true);
    expect('content' in bare).toBe(false);
  });

  it('存储里没有正文的章节是空章节', async () => {
    const { content: _content, contentLoaded: _loaded, ...bare } = chapter('nowhere', []);
    expect((await loadChapterWithContent(bare)).content).toEqual([]);
  });

  it('刷新书库并让指定的一章正文留在书库里：读到的是存储里已提交的内容', async () => {
    await ChapterContentService.saveChapterContent('b', [paragraph('b-p0', '后台任务写入的正文')], {
      bookId: BOOK_ID,
    });
    const fresh = await refreshBookWithChapter(BOOK_ID, 'b');
    expect(findChapterInBook(fresh!, 'b')?.content?.[0]?.text).toBe('后台任务写入的正文');
    expect(findChapterInBook(useBooksStore().getBookById(BOOK_ID)!, 'b')?.content?.[0]?.text).toBe(
      '后台任务写入的正文',
    );
    expect(await refreshBookWithChapter('missing-book', 'b')).toBeUndefined();
  });
});
