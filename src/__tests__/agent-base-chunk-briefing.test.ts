import './setup';
import { describe, expect, it } from 'vitest';
import type { Chapter, CharacterSetting, Novel, Paragraph } from 'src/models/novel';
import {
  collectChapterOpening,
  collectChunkBriefing,
  collectChunkReferences,
} from 'src/services/agent-base/chunk/chunk-briefing';
import { MemoryService } from 'src/services/memory-service';

/**
 * 翻译基底：「开译一章」「翻译一块」各需要哪些参考只在这里定义一次，
 * 站内翻译任务与外部 Agent（MCP）的翻译块都从这两个入口取，各自只负责呈现。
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

function chapter(id: string, title: string, translated: string, content: Paragraph[]): Chapter {
  return {
    id,
    title: {
      original: title,
      translation: { id: `t-${id}`, translation: translated, aiModelId: '' },
    },
    content,
    contentLoaded: true,
    createdAt: now,
    lastEdited: now,
  };
}

function character(id: string, name: string, alias?: string): CharacterSetting {
  return {
    id,
    name,
    sex: undefined,
    translation: { id: `ct-${id}`, translation: `译-${id}`, aiModelId: '' },
    aliases: alias
      ? [{ name: alias, translation: { id: `a-${id}`, translation: '卢克斯利亚', aiModelId: '' } }]
      : [],
  };
}

const LONG_LINE = '「あの日の約束を、わたしは決して忘れません」';
const dialogue = Array.from({ length: 12 }, (_, i) =>
  paragraph(`d${i}`, `「台詞その${i}です」`, `「这是第${i}句台词。」`),
);
const chapters = [
  chapter('c-inter', '間章　　森にて', '间章　　森林之中', []),
  chapter('c1', '第1話', '第1话', []),
  chapter('c2', '第2話', '第2话', []),
  chapter('c3', '第3話', '第3话', [...dialogue, paragraph('old', LONG_LINE, '「旧译」')]),
  chapter('c-new', '間章　　玉座にて', '', [
    paragraph('n0', '前置きの一文です。', '开场的一句话。'),
    paragraph('n1', 'ルクスリアが来た。ユズも一緒だ。'),
    paragraph('n2', LONG_LINE),
  ]),
];
const book: Pick<Novel, 'volumes' | 'terminologies' | 'characterSettings'> = {
  volumes: [{ id: 'v', title: '', chapters }],
  terminologies: [],
  characterSettings: [
    character('aria', 'アリア・ルクスリア', 'ルクスリア'),
    character('mira', 'ミラ・ルクスリア', 'ルクスリア'),
    character('yuzu', 'ユズ'),
  ],
};
const current = chapters[4]!;
const openingInput = {
  book,
  chapter: current,
  chapterParagraphs: current.content!,
  language: 'zh-CN' as const,
  tailCount: 2,
};

describe('翻译基底：开译一章的参考', () => {
  it('一次取齐：最近标题、同类标题、上一章末尾、前文译文的标点习惯', async () => {
    const opening = await collectChapterOpening({ ...openingInput, recentTitleCount: 3 });
    expect(opening.recentTitles.map((t) => t.original)).toEqual(['第1話', '第2話', '第3話']);
    expect(opening.similarTitles.map((t) => t.translation)).toEqual(['间章　　森林之中']);
    expect(opening.previousTail?.paragraphs.map((p) => p.id)).toEqual(['d11', 'old']);
    // 本章已有的一段译文也计入样本
    expect(opening.styleHints).toMatchObject({ sample_paragraphs: 14, quotes: { '「」': 13 } });
  });

  it('可以跳过用不上的部分：续块不重复给标题与标点统计，本章已有前文时不给上一章末尾', async () => {
    const opening = await collectChapterOpening({
      ...openingInput,
      skip: ['titles', 'styleHints'],
    });
    expect(opening.recentTitles).toEqual([]);
    expect(opening.similarTitles).toEqual([]);
    expect(opening.styleHints).toBeNull();
    expect(opening.previousTail).not.toBeNull();
    expect(
      (await collectChapterOpening({ ...openingInput, skip: ['previousTail'] })).previousTail,
    ).toBeNull();
  });

  it('全书第一章没有可参考的内容', async () => {
    const first = chapters[0]!;
    expect(
      await collectChapterOpening({ ...openingInput, chapter: first, chapterParagraphs: [] }),
    ).toEqual({ recentTitles: [], similarTitles: [], previousTail: null, styleHints: null });
  });
});

describe('翻译基底：翻译一块的参考', () => {
  it('命中的术语与角色（含只靠共用写法带出的）和与前文同文的段落', async () => {
    const targets = current.content!.slice(1);
    const briefing = await collectChunkBriefing({
      book,
      language: 'zh-CN',
      chunkText: targets.map((p) => p.text).join('\n'),
      location: { chapter: current, chapterParagraphs: current.content!, targets },
    });
    expect(briefing.entities.characters.map((c) => c.id).sort()).toEqual(['aria', 'mira', 'yuzu']);
    expect([...briefing.entities.sharedNameOnly.keys()].sort()).toEqual(['aria', 'mira']);
    expect(briefing.repeatedPassages).toEqual([
      expect.objectContaining({ paragraphId: 'n2', translation: '「旧译」' }),
    ]);
  });

  it('不知道这一块在哪一章时只匹配术语与角色', async () => {
    const briefing = await collectChunkBriefing({
      book,
      language: 'zh-CN',
      chunkText: `ユズが言った。${LONG_LINE}`,
    });
    expect(briefing.entities.characters.map((c) => c.id)).toEqual(['yuzu']);
    expect(briefing.repeatedPassages).toEqual([]);
  });
});

describe('翻译基底：取一块时一次给齐的参考（外部 Agent 的翻译块）', () => {
  const referencesInput = {
    book: { ...book, id: 'refs-book' },
    chapter: current,
    chapterParagraphs: current.content!,
    language: 'zh-CN' as const,
    continuityCount: 2,
    recentTitleCount: 3,
    followUp: false,
  };

  it('本章已有前文：带上紧邻的已译段落，不再给上一章末尾', async () => {
    const targets = current.content!.slice(1);
    const references = await collectChunkReferences({ ...referencesInput, targets });

    expect(references.contextBefore.map((p) => p.id)).toEqual(['n0']);
    expect(references.opening.previousTail).toBeNull();
    expect(references.opening.recentTitles.map((t) => t.original)).toEqual([
      '第1話',
      '第2話',
      '第3話',
    ]);
    expect(references.opening.styleHints).not.toBeNull();
    expect(references.chunkText).toBe(targets.map((p) => p.text).join('\n'));
    expect(references.entities.characters.map((c) => c.id).sort()).toEqual([
      'aria',
      'mira',
      'yuzu',
    ]);
    expect(references.repeatedPassages.map((p) => p.paragraphId)).toEqual(['n2']);
  });

  it('本章还没有前文：给上一章末尾，段数与衔接的段数相同', async () => {
    const references = await collectChunkReferences({
      ...referencesInput,
      targets: current.content!,
    });

    expect(references.contextBefore).toEqual([]);
    expect(references.opening.previousTail?.paragraphs.map((p) => p.id)).toEqual(['d11', 'old']);
  });

  it('续块不重复给标题与标点统计，衔接照常', async () => {
    const references = await collectChunkReferences({
      ...referencesInput,
      targets: current.content!.slice(1),
      followUp: true,
    });

    expect(references.opening.recentTitles).toEqual([]);
    expect(references.opening.similarTitles).toEqual([]);
    expect(references.opening.styleHints).toBeNull();
    expect(references.contextBefore.map((p) => p.id)).toEqual(['n0']);
  });

  it('没有要处理的段落：只留标题参考，不读上一章，也不选记忆', async () => {
    await MemoryService.createMemory('refs-book', 'ユズは料理が得意。', 'ユズ 擅长做饭');
    const references = await collectChunkReferences({ ...referencesInput, targets: [] });

    expect(references.opening.recentTitles).toHaveLength(3);
    expect(references.opening.previousTail).toBeNull();
    expect(references.opening.styleHints).toBeNull();
    expect(references.contextBefore).toEqual([]);
    expect(references.entities.characters).toEqual([]);
    expect(references.repeatedPassages).toEqual([]);
    expect(references.memories).toEqual([]);
    expect(
      (await collectChunkReferences({ ...referencesInput, targets: [], followUp: true })).opening
        .recentTitles,
    ).toEqual([]);
  });

  it('记忆按这一块的原文与命中的术语、角色选取', async () => {
    await MemoryService.createMemory('refs-book', 'ユズは料理が得意。', 'ユズ 擅长做饭');
    await MemoryService.createMemory(
      'refs-book',
      '魔導列車は王都を走る。',
      '魔導列車 译作魔导列车',
    );
    const references = await collectChunkReferences({
      ...referencesInput,
      targets: current.content!.slice(1),
    });

    expect(references.memories.map((memory) => memory.summary)).toEqual(['ユズ 擅长做饭']);
  });
});
