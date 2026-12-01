import './setup';
import { beforeEach, describe, expect, it } from 'vitest';
import type { Novel, Paragraph } from 'src/models/novel';
import { buildTranslationEdit } from 'src/services/agent-base/translation-edit';
import { saveParagraphTranslations } from 'src/services/agent-base/translation-write';
import { ChapterContentService } from 'src/services/chapter-content-service';
import { getLanguageTranslation } from 'src/services/localization/selection';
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
