import './setup';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Chapter, Novel, Paragraph, Volume } from 'src/models/novel';
import { ChapterContentService } from 'src/services/chapter-content-service';
import {
  collectBookProgress,
  countChapterProgress,
  countChaptersProgress,
  countStoredChaptersProgress,
  isTranslatedForLanguage,
  isUnfinishedChapter,
  listChapterRefs,
  summarizeBookProgress,
  summarizeChaptersProgress,
} from 'src/services/agent-base/chapter-progress';
import { getChapterTranslationStats } from 'src/utils';

/**
 * 章节翻译进度只有这一个定义：空段落不计，目标语言下当前选用的译文非空才算已译。
 * 站内工具（get_chapter_info 等）与外部 Agent 工具（get_book、取块、提交）都用它。
 */

const now = new Date(0);

function paragraph(id: string, text: string, translation?: string): Paragraph {
  return translation === undefined
    ? { id, text, selectedTranslationId: '', translations: [] }
    : {
        id,
        text,
        selectedTranslationId: `tr-${id}`,
        translations: [{ id: `tr-${id}`, translation, aiModelId: 'm', language: 'zh-CN' }],
      };
}

function chapter(id: string, content: Paragraph[] | undefined): Chapter {
  return {
    id,
    title: { original: id, translation: { id: `t-${id}`, translation: '', aiModelId: '' } },
    ...(content ? { content, contentLoaded: true } : {}),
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

afterEach(() => {
  vi.restoreAllMocks();
});

describe('基底 · 章节翻译进度（站内与外部 Agent 的工具共用）', () => {
  it('已译：目标语言下选用的译文非空才算', () => {
    expect(isTranslatedForLanguage(paragraph('a', '原文', '译文'), 'zh-CN')).toBe(true);
    expect(isTranslatedForLanguage(paragraph('a', '原文'), 'zh-CN')).toBe(false);
    // 只有空白的译文不算
    expect(isTranslatedForLanguage(paragraph('a', '原文', '  '), 'zh-CN')).toBe(false);
    // 别的语言的译文不算
    expect(isTranslatedForLanguage(paragraph('a', '原文', '译文'), 'en-US')).toBe(false);
    // 有译文版本但没有选用的不算
    expect(
      isTranslatedForLanguage(
        { ...paragraph('a', '原文', '译文'), selectedTranslationId: '' },
        'zh-CN',
      ),
    ).toBe(false);
  });

  it('一章的进度：空段落不计，给出总数、已译、剩余与第一个未译段落的下标', () => {
    const paragraphs = [
      paragraph('p0', '第一段', '译一'),
      paragraph('p1', ''),
      paragraph('p2', '   '),
      paragraph('p3', '第二段'),
      paragraph('p4', '第三段', '译三'),
      paragraph('p5', '第四段'),
    ];
    expect(countChapterProgress(paragraphs, 'zh-CN')).toEqual({
      total: 4,
      translated: 2,
      remainingUntranslated: 2,
      // 下标按整章段落（含空段落）计
      firstUntranslatedIndex: 3,
    });
  });

  it('空段落即使带着译文也不计入已译', () => {
    expect(
      countChapterProgress([paragraph('p0', '', '多余的译文'), paragraph('p1', '正文')], 'zh-CN'),
    ).toEqual({ total: 1, translated: 0, remainingUntranslated: 1, firstUntranslatedIndex: 1 });
  });

  it('全部译完时没有未译下标；没有段落时全为 0', () => {
    expect(countChapterProgress([paragraph('p0', '正文', '译文')], 'zh-CN')).toEqual({
      total: 1,
      translated: 1,
      remainingUntranslated: 0,
      firstUntranslatedIndex: null,
    });
    expect(countChapterProgress([], 'zh-CN')).toEqual({
      total: 0,
      translated: 0,
      remainingUntranslated: 0,
      firstUntranslatedIndex: null,
    });
  });

  it('换一种目标语言时按该语言统计', () => {
    const paragraphs = [paragraph('p0', '正文', '译文')];
    expect(countChapterProgress(paragraphs, 'en-US').translated).toBe(0);
  });

  it('多章统计：正文不在内存里的章节从存储读取', async () => {
    const load = vi
      .spyOn(ChapterContentService, 'loadChapterContentsBatch')
      .mockResolvedValue(new Map([['c2', [paragraph('q0', '正文', '译文'), paragraph('q1', '')]]]));
    const progress = await countChaptersProgress(
      [chapter('c1', [paragraph('p0', '正文')]), chapter('c2', undefined)],
      'zh-CN',
    );
    expect(load).toHaveBeenCalledWith(['c2']);
    expect(progress.get('c1')).toMatchObject({ total: 1, translated: 0 });
    expect(progress.get('c2')).toMatchObject({ total: 1, translated: 1 });
  });

  it('没译完的章节：有正文且已译数少于总数；没有正文的章节不算', () => {
    const progressOf = (total: number, translated: number) => ({
      total,
      translated,
      remainingUntranslated: total - translated,
      firstUntranslatedIndex: null,
    });
    expect(isUnfinishedChapter(progressOf(3, 1))).toBe(true);
    expect(isUnfinishedChapter(progressOf(3, 3))).toBe(false);
    expect(isUnfinishedChapter(progressOf(0, 0))).toBe(false);
    expect(isUnfinishedChapter(undefined)).toBe(false);
  });

  const done = (id: string) => chapter(id, [paragraph(`${id}-0`, '正文', '译文')]);
  const half = (id: string) =>
    chapter(id, [paragraph(`${id}-0`, '正文', '译文'), paragraph(`${id}-1`, '正文')]);
  const fresh = (id: string) => chapter(id, [paragraph(`${id}-0`, '正文')]);
  const empty = (id: string) => chapter(id, []);

  it('多章汇总：译完、译了一部分、还没开始的章节数，首个没译完的章节，末尾连着没译完的章数', async () => {
    const volumes = [
      volume('v1', [done('a'), empty('b'), half('c')]),
      volume('v2', [done('d'), fresh('e'), empty('f'), half('g')]),
    ];
    const refs = listChapterRefs(volumes);
    expect(refs.map((ref) => `${ref.volumeId}/${ref.chapter.id}`)).toEqual([
      'v1/a',
      'v1/b',
      'v1/c',
      'v2/d',
      'v2/e',
      'v2/f',
      'v2/g',
    ]);
    const progress = await countChaptersProgress(
      refs.map((ref) => ref.chapter),
      'zh-CN',
    );
    const summary = summarizeChaptersProgress(refs, progress);
    expect(summary).toMatchObject({
      translatedChapters: 2,
      inProgressChapters: 2,
      untranslatedChapters: 1,
      // 末尾的 e、g 没译完，中间没有正文的 f 跳过；再往前的 d 已译完
      trailingUnfinished: 2,
    });
    expect(summary.firstUnfinished).toMatchObject({ volumeId: 'v1', chapter: { id: 'c' } });

    // 只看一卷
    const second = summarizeChaptersProgress(listChapterRefs([volumes[1]!]), progress);
    expect(second.firstUnfinished?.chapter.id).toBe('e');
    expect(second).toMatchObject({ translatedChapters: 1, inProgressChapters: 1 });
  });

  it('全部译完时没有首个未译完章节，末尾未译完章数为 0', async () => {
    const refs = listChapterRefs([volume('v1', [done('a'), empty('b')])]);
    const progress = await countChaptersProgress(
      refs.map((ref) => ref.chapter),
      'zh-CN',
    );
    expect(summarizeChaptersProgress(refs, progress)).toEqual({
      translatedChapters: 1,
      inProgressChapters: 0,
      untranslatedChapters: 0,
      firstUnfinished: null,
      trailingUnfinished: 0,
    });
  });

  it('整本书的进度：附带最新几章有正文的章节', async () => {
    const book: Novel = {
      id: 'book',
      title: '书',
      createdAt: now,
      lastEdited: now,
      volumes: [volume('v1', [done('a'), half('b'), fresh('c'), empty('d')])],
    };
    const result = await collectBookProgress(book, 'zh-CN', { latestCount: 2 });
    expect(result.summary).toMatchObject({
      translatedChapters: 1,
      inProgressChapters: 1,
      untranslatedChapters: 1,
      trailingUnfinished: 2,
    });
    // 没有正文的 d 不算最新章节
    expect(result.latest.map((ref) => ref.chapter.id)).toEqual(['b', 'c']);
    expect(result.progress.get('b')).toMatchObject({ total: 2, translated: 1 });

    const noVolumes = await collectBookProgress({ ...book, volumes: [] }, 'zh-CN', {
      latestCount: 2,
    });
    expect(noVolumes.latest).toEqual([]);
    expect(noVolumes.summary.firstUnfinished).toBeNull();
  });
});

describe('基底 · 界面上的翻译进度（目录、书库、阅读页）', () => {
  it('按章节 ID 从存储读正文统计：不用内存里的正文，存储里没有正文的章节按空章节算', async () => {
    const load = vi.spyOn(ChapterContentService, 'loadChapterContentsBatch').mockResolvedValue(
      new Map<string, Paragraph[] | undefined>([
        ['c1', [paragraph('a', '一', '译'), paragraph('b', '二'), paragraph('e', '  ')]],
        ['c2', undefined],
      ]),
    );
    const progress = await countStoredChaptersProgress(['c1', 'c2'], 'zh-CN');
    expect(load).toHaveBeenCalledWith(['c1', 'c2']);
    expect(progress.get('c1')).toMatchObject({ total: 2, translated: 1 });
    expect(progress.get('c2')).toMatchObject({ total: 0, translated: 0 });
    // 没有章节时不读存储
    load.mockClear();
    expect((await countStoredChaptersProgress([], 'zh-CN')).size).toBe(0);
    expect(load).not.toHaveBeenCalled();
  });

  it('整本书的汇总：段落总数与已译数，以及首个没译完的章节（没有正文的章节不算）', () => {
    const volumes = [
      volume('v1', [chapter('empty', []), chapter('done', []), chapter('partial', [])]),
      volume('v2', [chapter('todo', [])]),
    ];
    const progress = new Map([
      ['empty', countChapterProgress([], 'zh-CN')],
      ['done', countChapterProgress([paragraph('a', '一', '译')], 'zh-CN')],
      [
        'partial',
        countChapterProgress([paragraph('b', '二', '译'), paragraph('c', '三')], 'zh-CN'),
      ],
      ['todo', countChapterProgress([paragraph('d', '四')], 'zh-CN')],
    ]);
    expect(summarizeBookProgress(volumes, progress)).toEqual({
      total: 4,
      translated: 2,
      firstUnfinishedChapterId: 'partial',
    });
    // 全部译完、或书里没有章节时没有「首个没译完的章节」
    expect(
      summarizeBookProgress([volume('v1', [chapter('done', [])])], progress)
        .firstUnfinishedChapterId,
    ).toBeNull();
    expect(summarizeBookProgress([], new Map())).toEqual({
      total: 0,
      translated: 0,
      firstUnfinishedChapterId: null,
    });
  });

  it('与界面原先的统计口径一致：换成基底的定义后数字不变', () => {
    const paragraphs: Paragraph[] = [
      paragraph('a', '原文', '译文'),
      paragraph('b', '原文'),
      // 选用的译文只有空白：两边都不算已译
      paragraph('c', '原文', '   '),
      // 空段落带着译文：两边都不计
      paragraph('d', '  ', '译文'),
      paragraph('e', ''),
      // 选用的是另一种语言的版本
      {
        id: 'f',
        text: '原文',
        selectedTranslationId: 'en',
        translations: [{ id: 'en', translation: 'English', aiModelId: 'm', language: 'en-US' }],
      },
      // 有版本但没有选用
      {
        id: 'g',
        text: '原文',
        selectedTranslationId: '',
        translations: [{ id: 'x', translation: '译文', aiModelId: 'm', language: 'zh-CN' }],
      },
    ];
    for (const language of ['zh-CN', 'zh-TW', 'en-US'] as const) {
      const base = countChapterProgress(paragraphs, language);
      expect({ total: base.total, translated: base.translated }).toEqual(
        getChapterTranslationStats(paragraphs, language),
      );
    }
    expect(countChapterProgress(paragraphs, 'zh-CN')).toMatchObject({ total: 5, translated: 1 });
  });
});
