import './setup';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Novel, Paragraph } from 'src/models/novel';
import { buildTranslationEdit } from 'src/services/agent-base/translation/translation-edit';
import {
  saveParagraphTranslations,
  submitChapterTranslations,
} from 'src/services/agent-base/translation/translation-write';
import { BookService } from 'src/services/book-service';
import { ChapterContentService } from 'src/services/chapter-content-service';
import { getLanguageTranslation, getNameTranslation } from 'src/services/localization/selection';
import { useBooksStore } from 'src/stores/books';
import { useContextStore } from 'src/stores/context';

/**
 * 译文写入：把一批段落译文的修改写进章节并刷新书库。外部 Agent 的 submit_translations
 * 经由这里落盘，自己不直接使用书库 store。
 */

const now = new Date(0);
const BOOK_ID = 'translation-write-book';

function paragraph(id: string, text: string): Paragraph {
  return { id, text, selectedTranslationId: '', translations: [] };
}

function testBook(): Novel {
  return {
    id: BOOK_ID,
    title: '写入测试',
    targetLanguage: 'zh-CN',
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
            content: [paragraph('p0', '一つ目'), paragraph('p1', '二つ目')],
            contentLoaded: true,
            createdAt: now,
            lastEdited: now,
          },
        ],
      },
    ],
  };
}

function edit(target: Paragraph, text: string) {
  return buildTranslationEdit(target, text, {
    mode: 'append',
    language: 'zh-CN',
    modelId: 'external:test',
  });
}

describe('基底 · 写入段落译文', () => {
  beforeEach(async () => {
    await useBooksStore().addBook(testBook());
  });

  it('写入后返回这一章的全部段落，存储与书库都是新的译文', async () => {
    const updated = await saveParagraphTranslations(BOOK_ID, 'c1', 'zh-CN', [
      edit(paragraph('p1', '二つ目'), '第二段'),
    ]);

    expect(updated.map((p) => p.id)).toEqual(['p0', 'p1']);
    expect(getLanguageTranslation(updated[0]!, 'zh-CN')).toBeUndefined();
    expect(getLanguageTranslation(updated[1]!, 'zh-CN')?.translation).toBe('第二段');

    const stored = (await ChapterContentService.loadChapterContent('c1'))!;
    expect(getLanguageTranslation(stored[1]!, 'zh-CN')?.translation).toBe('第二段');

    const inLibrary = useBooksStore().getBookById(BOOK_ID)!.volumes![0]!.chapters![0]!.content!;
    expect(getLanguageTranslation(inLibrary[1]!, 'zh-CN')?.translation).toBe('第二段');
  });

  it('要求的书籍目标语言与书现在的不一致时拒绝写入', async () => {
    await expect(
      saveParagraphTranslations(BOOK_ID, 'c1', 'en-US', [edit(paragraph('p0', '一つ目'), 'One')], {
        expectedBookLanguage: 'en-US',
      }),
    ).rejects.toThrow('BOOK_TARGET_LANGUAGE_CHANGED');
    const stored = (await ChapterContentService.loadChapterContent('c1'))!;
    expect(stored[0]!.translations).toEqual([]);
  });

  it('目标语言一致时照常写入', async () => {
    const updated = await saveParagraphTranslations(
      BOOK_ID,
      'c1',
      'zh-CN',
      [edit(paragraph('p0', '一つ目'), '第一段')],
      { expectedBookLanguage: 'zh-CN' },
    );
    expect(getLanguageTranslation(updated[0]!, 'zh-CN')?.translation).toBe('第一段');
  });
});

describe('基底 · 提交一批译文（校验 → 写入 → 机械校验 → 标题）', () => {
  beforeEach(async () => {
    await useBooksStore().addBook(testBook());
  });

  const libraryChapter = () => useBooksStore().getBookById(BOOK_ID)!.volumes![0]!.chapters![0]!;
  const submit = (
    items: unknown[],
    options: Partial<Parameters<typeof submitChapterTranslations>[4]> = {},
  ) =>
    submitChapterTranslations(
      useBooksStore().getBookById(BOOK_ID)!,
      libraryChapter(),
      'zh-CN',
      items,
      {
        validation: {},
        mode: 'append',
        modelId: 'external:test',
        ...options,
      },
    );

  it('通过校验的条目写入，没通过的只在校验结果里；带回写入后的段落与进度', async () => {
    const result = await submit([
      { paragraph_id: 'p0', translated_text: '第一段' },
      { paragraph_id: 'nope-nope', translated_text: '没有这一段' },
    ]);

    expect(result.savedCount).toBe(1);
    expect(result.validation.accepted.map((item) => item.paragraph.id)).toEqual(['p0']);
    expect(result.validation.failed.map((item) => item.code)).toEqual(['PARAGRAPH_NOT_FOUND']);
    expect(getLanguageTranslation(result.paragraphs[0]!, 'zh-CN')?.translation).toBe('第一段');
    expect(result.progress).toEqual({
      total: 2,
      translated: 1,
      remainingUntranslated: 1,
      firstUntranslatedIndex: 1,
    });
    expect(result.titleUpdated).toBe(false);

    const stored = (await ChapterContentService.loadChapterContent('c1'))!;
    expect(getLanguageTranslation(stored[0]!, 'zh-CN')?.translation).toBe('第一段');
    expect(stored[0]!.translations[0]!.aiModelId).toBe('external:test');
  });

  it('append 追加新版本并选用；overwrite 就地改写当前选用的版本', async () => {
    await submit([{ paragraph_id: 'p0', translated_text: '初稿' }]);
    await submit([{ paragraph_id: 'p0', translated_text: '二稿' }]);
    let stored = (await ChapterContentService.loadChapterContent('c1'))![0]!;
    expect(stored.translations.map((value) => value.translation)).toEqual(['初稿', '二稿']);

    await submit([{ paragraph_id: 'p0', translated_text: '改过的二稿' }], { mode: 'overwrite' });
    stored = (await ChapterContentService.loadChapterContent('c1'))![0]!;
    expect(stored.translations.map((value) => value.translation)).toEqual(['初稿', '改过的二稿']);
  });

  it('没有条目通过校验时不写正文，段落与进度是原样', async () => {
    const result = await submit([{ paragraph_id: 'p0', translated_text: '' }]);

    expect(result.savedCount).toBe(0);
    expect(result.validation.failed.map((item) => item.code)).toEqual(['MISSING_TRANSLATION']);
    expect(result.reviewNotes).toEqual([]);
    expect(result.progress.translated).toBe(0);
    const stored = (await ChapterContentService.loadChapterContent('c1'))!;
    expect(stored[0]!.translations).toEqual([]);
  });

  it('校验用哪些规则由调用方给：打开原文前缀校验后，没带前缀的条目不写入', async () => {
    const result = await submit(
      [
        { paragraph_id: 'p0', translated_text: '第一段' },
        { paragraph_id: 'p1', translated_text: '第二段', original_text_prefix: '二つ目' },
      ],
      { validation: { prefixValidation: true } },
    );

    expect(result.validation.failed.map((item) => item.code)).toEqual([
      'MISSING_ORIGINAL_TEXT_PREFIX',
    ]);
    expect(result.savedCount).toBe(1);
    expect(getLanguageTranslation(result.paragraphs[1]!, 'zh-CN')?.translation).toBe('第二段');
  });

  it('写入之后对写入的条目做机械校验，结果只是提醒', async () => {
    const result = await submit([{ paragraph_id: 'p0', translated_text: 'これは残った' }]);

    expect(result.savedCount).toBe(1);
    expect(result.reviewNotes.join('\n')).toContain('p0');
    expect(result.reviewNotes.join('\n')).toContain('kana');
  });

  it('一并给了标题译文时写入标题，这一章的正文仍留在书库里', async () => {
    const result = await submit([{ paragraph_id: 'p0', translated_text: '第一段' }], {
      titleTranslation: '第1话',
    });

    expect(result.titleUpdated).toBe(true);
    const chapter = libraryChapter();
    expect(typeof chapter.title === 'object' && getNameTranslation(chapter.title, 'zh-CN')).toEqual(
      expect.objectContaining({ translation: '第1话', aiModelId: 'external:test' }),
    );
    expect(getLanguageTranslation(chapter.content![0]!, 'zh-CN')?.translation).toBe('第一段');
  });

  it('只有标题、没有条目通过校验时仍写标题', async () => {
    const result = await submit([{ paragraph_id: 'p0', translated_text: '' }], {
      titleTranslation: '第1话',
    });

    expect(result.savedCount).toBe(0);
    expect(result.titleUpdated).toBe(true);
  });

  it('要求的书籍目标语言与书现在的不一致时拒绝写入', async () => {
    await expect(
      submitChapterTranslations(
        useBooksStore().getBookById(BOOK_ID)!,
        libraryChapter(),
        'en-US',
        [{ paragraph_id: 'p0', translated_text: 'One' }],
        { validation: {}, mode: 'append', modelId: 'm', expectedBookLanguage: 'en-US' },
      ),
    ).rejects.toThrow('BOOK_TARGET_LANGUAGE_CHANGED');
  });
});

describe('基底 · 写入后书库里留哪一章的正文', () => {
  const TWO = 'translation-write-two-chapters';
  const twoChapterBook = (): Novel => {
    const book = testBook();
    const first = book.volumes![0]!.chapters![0]!;
    return {
      ...book,
      id: TWO,
      volumes: [
        {
          ...book.volumes![0]!,
          chapters: [
            { ...first, id: 'w1', content: [paragraph('a0', '一つ目')] },
            { ...first, id: 'w2', content: [paragraph('b0', '別の章')] },
          ],
        },
      ],
    };
  };
  const loadedChapters = () =>
    useBooksStore()
      .getBookById(TWO)!
      .volumes![0]!.chapters!.filter((chapter) => chapter.content !== undefined)
      .map((chapter) => chapter.id);
  const writeFirstChapter = () =>
    saveParagraphTranslations(TWO, 'w1', 'zh-CN', [edit(paragraph('a0', '一つ目'), '第一段')], {
      keepLoaded: 'openChapter',
    });

  beforeEach(async () => {
    await useBooksStore().addBook(twoChapterBook());
    useContextStore().setCurrentBook(null);
  });

  it('默认：写入的这一章留在书库里', async () => {
    await saveParagraphTranslations(TWO, 'w1', 'zh-CN', [
      edit(paragraph('a0', '一つ目'), '第一段'),
    ]);
    expect(loadedChapters()).toEqual(['w1']);
  });

  it('openChapter：界面打开着另一章时留的是打开的那一章，仍带回写入那一章的段落', async () => {
    useContextStore().setCurrentBook(TWO);
    useContextStore().setCurrentChapter('w2');

    const updated = await writeFirstChapter();

    expect(getLanguageTranslation(updated[0]!, 'zh-CN')?.translation).toBe('第一段');
    expect(loadedChapters()).toEqual(['w2']);
    const stored = (await ChapterContentService.loadChapterContent('w1'))!;
    expect(getLanguageTranslation(stored[0]!, 'zh-CN')?.translation).toBe('第一段');
  });

  it('openChapter：没有打开这本书时书库里不留正文', async () => {
    const updated = await writeFirstChapter();

    expect(getLanguageTranslation(updated[0]!, 'zh-CN')?.translation).toBe('第一段');
    expect(loadedChapters()).toEqual([]);
  });

  it('openChapter：打开着的就是写入的这一章时只刷新一次', async () => {
    useContextStore().setCurrentBook(TWO);
    useContextStore().setCurrentChapter('w1');
    const refresh = vi.spyOn(useBooksStore(), 'refreshBookFromStorage');

    await writeFirstChapter();

    expect(refresh).toHaveBeenCalledTimes(1);
    expect(loadedChapters()).toEqual(['w1']);
    const inLibrary = useBooksStore().getBookById(TWO)!.volumes![0]!.chapters![0]!.content!;
    expect(getLanguageTranslation(inLibrary[0]!, 'zh-CN')?.translation).toBe('第一段');
  });

  it('两种留法走同一条写入路径：都经由书库的写入动作，写一次存储、刷新一次书库', async () => {
    useContextStore().setCurrentBook(TWO);
    useContextStore().setCurrentChapter('w2');
    const viaStore = vi.spyOn(useBooksStore(), 'editParagraphTranslations');
    const write = vi.spyOn(BookService, 'editParagraphTranslations');
    const refresh = vi.spyOn(useBooksStore(), 'refreshBookFromStorage');

    await writeFirstChapter();

    expect(viaStore).toHaveBeenCalledTimes(1);
    expect(write).toHaveBeenCalledTimes(1);
    expect(refresh.mock.calls).toEqual([
      [
        TWO,
        'w2',
        { invalidateChapters: ['w1'], reason: 'translation-only', editedChapterId: 'w1' },
      ],
    ]);
  });
});

describe('书库的写入动作 · 写入后留哪一章的正文', () => {
  const STORE_BOOK = 'books-store-keep-loaded';
  const chapters = () => useBooksStore().getBookById(STORE_BOOK)!.volumes![0]!.chapters!;
  const loaded = () =>
    chapters()
      .filter((chapter) => chapter.content !== undefined)
      .map((chapter) => chapter.id);
  const write = (...keep: [] | [string | null]) =>
    useBooksStore().editParagraphTranslations(
      STORE_BOOK,
      'w1',
      'zh-CN',
      [edit(paragraph('a0', '一つ目'), '第一段')],
      undefined,
      ...keep,
    );

  beforeEach(async () => {
    const book = testBook();
    const first = book.volumes![0]!.chapters![0]!;
    await useBooksStore().addBook({
      ...book,
      id: STORE_BOOK,
      volumes: [
        {
          ...book.volumes![0]!,
          chapters: [
            { ...first, id: 'w1', content: [paragraph('a0', '一つ目')] },
            { ...first, id: 'w2', content: [paragraph('b0', '別の章')] },
          ],
        },
      ],
    });
  });

  it('不指定时留写入的这一章，带回书库里这一章的段落', async () => {
    const paragraphs = await write();
    expect(loaded()).toEqual(['w1']);
    expect(paragraphs).toEqual(chapters()[0]!.content);
    expect(getLanguageTranslation(paragraphs[0]!, 'zh-CN')?.translation).toBe('第一段');
  });

  it('指定另一章时留那一章，仍带回写入那一章的段落', async () => {
    const paragraphs = await write('w2');
    expect(loaded()).toEqual(['w2']);
    expect(paragraphs.map((item) => item.id)).toEqual(['a0']);
    expect(getLanguageTranslation(paragraphs[0]!, 'zh-CN')?.translation).toBe('第一段');
  });

  it('指定 null 时不留正文，仍带回写入那一章的段落', async () => {
    const paragraphs = await write(null);
    expect(loaded()).toEqual([]);
    expect(getLanguageTranslation(paragraphs[0]!, 'zh-CN')?.translation).toBe('第一段');
  });

  it('指定的就是写入的这一章时与不指定相同', async () => {
    const paragraphs = await write('w1');
    expect(loaded()).toEqual(['w1']);
    expect(paragraphs).toEqual(chapters()[0]!.content);
  });
});
