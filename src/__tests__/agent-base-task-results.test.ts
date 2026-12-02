import './setup';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Novel, Paragraph } from 'src/models/novel';
import { saveTaskParagraphResults } from 'src/services/agent-base/tasks/task-results';
import { BookService } from 'src/services/book-service';
import { ChapterContentService } from 'src/services/chapter-content-service';
import { getLanguageTranslation } from 'src/services/localization/selection';
import { useBooksStore } from 'src/stores/books';

/**
 * 任务结果的写入：站内翻译 / 润色 / 校对任务交回的一批段落译文，经由基底的译文写入
 * （translation-write）落盘，与工具写译文是同一条路径。
 */

const now = new Date(0);
const BOOK_ID = 'task-results-book';

function paragraph(id: string, text: string, translation?: string): Paragraph {
  return {
    id,
    text,
    selectedTranslationId: translation ? `${id}-cn` : '',
    translations: translation
      ? [{ id: `${id}-cn`, translation, aiModelId: 'old-model', language: 'zh-CN' }]
      : [],
  };
}

function testBook(): Novel {
  return {
    id: BOOK_ID,
    title: '任务结果',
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
            content: [paragraph('p0', '一つ目', '旧译'), paragraph('p1', '二つ目')],
            contentLoaded: true,
            createdAt: now,
            lastEdited: now,
          },
          {
            id: 'c2',
            title: {
              original: '第2話',
              translation: { id: 't-c2', translation: '', aiModelId: '' },
            },
            content: [paragraph('q0', '三つ目')],
            contentLoaded: true,
            createdAt: now,
            lastEdited: now,
          },
        ],
      },
    ],
  };
}

function save(
  results: Parameters<typeof saveTaskParagraphResults>[0]['results'],
  overrides: Partial<Parameters<typeof saveTaskParagraphResults>[0]> = {},
) {
  return saveTaskParagraphResults({
    bookId: BOOK_ID,
    chapterId: 'c1',
    language: 'zh-CN',
    modelId: 'task-model',
    sourceParagraphs: [paragraph('p0', '一つ目'), paragraph('p1', '二つ目')],
    results,
    ...overrides,
  });
}

describe('基底 · 保存任务交回的段落译文', () => {
  beforeEach(async () => {
    await useBooksStore().addBook(testBook());
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('追加为新版本并选用，旧版本保留；记在任务的模型与目标语言名下', async () => {
    const updated = await save([{ id: 'p0', translation: '新译' }]);

    expect(updated.map((value) => value.id)).toEqual(['p0', 'p1']);
    const stored = (await ChapterContentService.loadChapterContent('c1'))![0]!;
    expect(stored.translations.map((value) => value.translation)).toEqual(['旧译', '新译']);
    const selected = getLanguageTranslation(stored, 'zh-CN')!;
    expect(selected.translation).toBe('新译');
    expect(selected.aiModelId).toBe('task-model');
    expect(selected.language).toBe('zh-CN');
  });

  it('带上这次参考的记忆与打分明细；没有给时不写这两个字段', async () => {
    const breakdown = {
      semantic: 0.8,
      keyword: 0,
      recency: 0,
      semanticWeighted: 0.8,
      keywordWeighted: 0,
      recencyWeighted: 0,
      total: 0.8,
    };
    await save([
      {
        id: 'p0',
        translation: '甲',
        referencedMemories: ['m1'],
        memoryScoreBreakdown: { m1: breakdown },
      },
      { id: 'p1', translation: '乙' },
    ]);

    const stored = (await ChapterContentService.loadChapterContent('c1'))!;
    const first = getLanguageTranslation(stored[0]!, 'zh-CN')!;
    expect(first.referencedMemories).toEqual(['m1']);
    expect(first.memoryScoreBreakdown).toEqual({ m1: breakdown });
    const second = getLanguageTranslation(stored[1]!, 'zh-CN')!;
    expect(second).not.toHaveProperty('referencedMemories');
    expect(second).not.toHaveProperty('memoryScoreBreakdown');
  });

  it('写入另一种语言时只动那种语言：简中的版本与选用不变', async () => {
    await save([{ id: 'p0', translation: 'English' }], { language: 'en-US' });

    const stored = (await ChapterContentService.loadChapterContent('c1'))![0]!;
    expect(getLanguageTranslation(stored, 'en-US')?.translation).toBe('English');
    expect(getLanguageTranslation(stored, 'zh-CN')?.translation).toBe('旧译');
    expect(stored.selectedTranslationId).toBe('p0-cn');
  });

  it('同样的结果再交一次不新增版本', async () => {
    await save([{ id: 'p1', translation: '乙' }]);
    await save([{ id: 'p1', translation: '乙' }]);

    const stored = (await ChapterContentService.loadChapterContent('c1'))![1]!;
    expect(stored.translations).toHaveLength(1);
  });

  it('写入之后书库里这一章是新的译文（正文保持已载入）', async () => {
    await save([{ id: 'p1', translation: '乙' }]);

    const chapter = useBooksStore().getBookById(BOOK_ID)!.volumes![0]!.chapters![0]!;
    expect(getLanguageTranslation(chapter.content![1]!, 'zh-CN')?.translation).toBe('乙');
  });

  it('与工具写译文走同一条路径：一批结果只写一次存储', async () => {
    const write = vi.spyOn(BookService, 'editParagraphTranslations');
    const viaStore = vi.spyOn(useBooksStore(), 'editParagraphTranslations');
    await save([
      { id: 'p0', translation: '甲' },
      { id: 'p1', translation: '乙' },
    ]);

    expect(viaStore).toHaveBeenCalledTimes(1);
    expect(write).toHaveBeenCalledTimes(1);
    expect(write.mock.calls[0]![3]).toHaveLength(2);
  });

  it('结果里的段落不在这次执行的原文里：PARAGRAPH_OUTSIDE_EXECUTION，什么都不写', async () => {
    const write = vi.spyOn(BookService, 'editParagraphTranslations');
    await expect(
      save([
        { id: 'p0', translation: '甲' },
        { id: 'q0', translation: '别的章节' },
      ]),
    ).rejects.toThrow('PARAGRAPH_OUTSIDE_EXECUTION');
    expect(write).not.toHaveBeenCalled();
  });

  it('原文在执行期间被改过：PARAGRAPH_SOURCE_CHANGED，不写入', async () => {
    await expect(
      save([{ id: 'p0', translation: '甲' }], {
        sourceParagraphs: [paragraph('p0', '改过的原文')],
      }),
    ).rejects.toThrow('PARAGRAPH_SOURCE_CHANGED');
    const stored = (await ChapterContentService.loadChapterContent('c1'))![0]!;
    expect(stored.translations.map((value) => value.translation)).toEqual(['旧译']);
  });

  it('空的一批照常经过写入入口，返回这一章现在的段落', async () => {
    const updated = await save([]);
    expect(updated.map((value) => value.id)).toEqual(['p0', 'p1']);
  });
});
