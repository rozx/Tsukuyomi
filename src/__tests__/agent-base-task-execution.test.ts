import './setup';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Novel, Paragraph } from 'src/models/novel';
import {
  isAskUserSkippedForBook,
  isOriginalTextValidatedForBook,
  readBookBrief,
  readOpenContext,
  resolveCurrentLanguages,
  runBookWriteExecution,
} from 'src/services/agent-base/task-execution';
import { BookExecutionGuard } from 'src/services/book-execution-guard';
import { BookService } from 'src/services/book-service';
import { useBooksStore } from 'src/stores/books';
import { useContextStore } from 'src/stores/context';
import { useSettingsStore } from 'src/stores/settings';
import { webLocksFixture } from './web-locks-fixture';

/**
 * 站内任务一次执行的外围：占用一本书再执行、这次执行用的语言、用户正打开的位置，
 * 以及任务开头要读的书籍级资料与开关。任务管线经由这里取，不自己去读各个 store。
 */

const now = new Date(0);
const BOOK_ID = 'task-execution-book';

function paragraph(id: string, text: string): Paragraph {
  return { id, text, selectedTranslationId: '', translations: [] };
}

function testBook(overrides: Partial<Novel> = {}): Novel {
  return {
    id: BOOK_ID,
    title: '月下旅人',
    targetLanguage: 'zh-TW',
    createdAt: now,
    lastEdited: now,
    volumes: [
      {
        id: 'v1',
        title: { original: '第一卷', translation: { id: 't-v1', translation: '', aiModelId: '' } },
        chapters: [
          {
            id: 'c1',
            title: {
              original: '第1話',
              translation: { id: 't-c1', translation: '', aiModelId: '' },
            },
            content: [paragraph('p0', '一つ目')],
            contentLoaded: true,
            createdAt: now,
            lastEdited: now,
          },
        ],
      },
    ],
    ...overrides,
  };
}

const owner = { label: '聊天助手', labelKey: 'bookUi.execution.assistantOwnerDefault' } as const;
const bookMissing = () => new Error('BOOK_GONE');

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('基底 · 占用一本书再执行', () => {
  beforeEach(async () => {
    vi.stubGlobal('navigator', { locks: webLocksFixture() });
    await useBooksStore().addBook(testBook());
  });

  it('执行期间这本书被占用，别处看得到占用者与所在章节；结束后释放并带回结果', async () => {
    const result = await runBookWriteExecution(
      { bookId: BOOK_ID, chapterId: 'c1', owner, bookMissing },
      async () => {
        expect(await BookExecutionGuard.occupants(BOOK_ID)).toEqual([
          expect.objectContaining({ ...owner, chapterId: 'c1' }),
        ]);
        await expect(BookExecutionGuard.commit(BOOK_ID, async () => {})).rejects.toThrow(
          'TARGET_BUSY',
        );
        return 'done';
      },
    );

    expect(result).toBe('done');
    expect(await BookExecutionGuard.occupants(BOOK_ID)).toEqual([]);
    await expect(BookExecutionGuard.commit(BOOK_ID, async () => {})).resolves.toBeUndefined();
  });

  it('没有指定章节时占用者不带章节', async () => {
    await runBookWriteExecution({ bookId: BOOK_ID, owner, bookMissing }, async () => {
      const [occupant] = await BookExecutionGuard.occupants(BOOK_ID);
      expect(occupant).not.toHaveProperty('chapterId');
    });
  });

  it('开始之前先从存储刷新书库里的这本书，指定的章节保持正文已载入', async () => {
    // 别的页面改了存储，本页书库里的还是旧的
    await BookService.updateBookFields(BOOK_ID, { title: '改过的书名' });
    expect(useBooksStore().getBookById(BOOK_ID)?.title).toBe('月下旅人');

    await runBookWriteExecution({ bookId: BOOK_ID, chapterId: 'c1', owner, bookMissing }, () => {
      const book = useBooksStore().getBookById(BOOK_ID)!;
      expect(book.title).toBe('改过的书名');
      expect(book.volumes![0]!.chapters![0]!.content?.map((value) => value.id)).toEqual(['p0']);
      return Promise.resolve();
    });
  });

  it('书已经不在存储里：不执行，抛出调用方给的错误，占用随之释放', async () => {
    await BookService.deleteBook(BOOK_ID);
    const run = vi.fn(() => Promise.resolve('never'));

    await expect(
      runBookWriteExecution({ bookId: BOOK_ID, owner, bookMissing }, run),
    ).rejects.toThrow('BOOK_GONE');
    expect(run).not.toHaveBeenCalled();
    expect(await BookExecutionGuard.occupants(BOOK_ID)).toEqual([]);
  });

  it('书正被独占提交时拒绝开始', async () => {
    const run = vi.fn(() => Promise.resolve('never'));
    await BookExecutionGuard.commit(BOOK_ID, async () => {
      await expect(
        runBookWriteExecution({ bookId: BOOK_ID, owner, bookMissing }, run),
      ).rejects.toThrow('TARGET_BUSY');
    });
    expect(run).not.toHaveBeenCalled();
  });
});

describe('基底 · 这次执行用的语言', () => {
  it('没有书时以界面语言为目标语言', async () => {
    await useSettingsStore().updateSettings({ uiLocale: 'en-US' });
    expect(resolveCurrentLanguages(null)).toEqual({ uiLocale: 'en-US', targetLanguage: 'en-US' });
  });

  it('有书时用书的目标语言', async () => {
    await useSettingsStore().updateSettings({ uiLocale: 'en-US' });
    await useBooksStore().addBook(testBook());
    expect(resolveCurrentLanguages(BOOK_ID)).toEqual({
      uiLocale: 'en-US',
      targetLanguage: 'zh-TW',
    });
  });

  it('书不在书库里或没有设目标语言时为简中', async () => {
    await useSettingsStore().updateSettings({ uiLocale: 'en-US' });
    expect(resolveCurrentLanguages('missing').targetLanguage).toBe('zh-CN');
    const { targetLanguage: _unset, ...withoutLanguage } = testBook();
    await useBooksStore().addBook(withoutLanguage as Novel);
    expect(resolveCurrentLanguages(BOOK_ID).targetLanguage).toBe('zh-CN');
  });
});

describe('基底 · 用户正打开的位置', () => {
  it('给出打开的书与章节、选中与鼠标所在的段落', () => {
    const contextStore = useContextStore();
    contextStore.setCurrentBook('book-1');
    contextStore.setCurrentChapter('chapter-1');
    contextStore.setSelectedParagraph('p-selected');
    contextStore.setHoveredParagraph('p-hovered');

    expect(readOpenContext()).toEqual({
      currentBookId: 'book-1',
      currentChapterId: 'chapter-1',
      hoveredParagraphId: 'p-hovered',
      selectedParagraphId: 'p-selected',
    });
  });

  it('什么都没打开时各项为 null', () => {
    useContextStore().setCurrentBook(null);
    expect(readOpenContext()).toMatchObject({ currentBookId: null, currentChapterId: null });
  });
});

describe('基底 · 任务开头读的书籍级资料与开关', () => {
  it('书籍资料：书名、简介、标签与是否跳过追问；没有的字段不出现', async () => {
    await useBooksStore().addBook(
      testBook({ description: '简介', tags: ['奇幻'], skipAskUser: true }),
    );
    expect(await readBookBrief(BOOK_ID)).toEqual({
      title: '月下旅人',
      description: '简介',
      tags: ['奇幻'],
      skipAskUser: true,
    });

    await useBooksStore().addBook(testBook({ id: 'plain-book' }));
    expect(await readBookBrief('plain-book')).toEqual({ title: '月下旅人' });
  });

  it('书不存在时书籍资料为 null', async () => {
    expect(await readBookBrief('missing')).toBeNull();
  });

  it('是否跳过追问：书上打开了才是 true', async () => {
    await useBooksStore().addBook(testBook({ skipAskUser: true }));
    await useBooksStore().addBook(testBook({ id: 'ask-book' }));
    expect(await isAskUserSkippedForBook(BOOK_ID)).toBe(true);
    expect(await isAskUserSkippedForBook('ask-book')).toBe(false);
    expect(await isAskUserSkippedForBook('missing')).toBe(false);
  });

  it('是否校验原文开头：书上打开了才是 true', async () => {
    await useBooksStore().addBook(testBook({ enableOriginalTextValidation: true }));
    await useBooksStore().addBook(testBook({ id: 'plain-book' }));
    expect(isOriginalTextValidatedForBook(BOOK_ID)).toBe(true);
    expect(isOriginalTextValidatedForBook('plain-book')).toBe(false);
    expect(isOriginalTextValidatedForBook('missing')).toBe(false);
  });
});
