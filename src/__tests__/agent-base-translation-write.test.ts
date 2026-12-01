import './setup';
import { beforeEach, describe, expect, it } from 'vitest';
import type { Novel, Paragraph } from 'src/models/novel';
import { buildTranslationEdit } from 'src/services/agent-base/translation-edit';
import {
  saveParagraphTranslations,
  submitChapterTranslations,
} from 'src/services/agent-base/translation-write';
import { ChapterContentService } from 'src/services/chapter-content-service';
import { getLanguageTranslation, getNameTranslation } from 'src/services/localization/selection';
import { useBooksStore } from 'src/stores/books';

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
