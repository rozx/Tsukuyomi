import './setup';
import { beforeEach, describe, expect, it } from 'vitest';
import type { Chapter, CharacterSetting, Novel, Paragraph } from 'src/models/novel';
import { captureExecutionLanguages } from 'src/services/ai/tasks/utils/execution-languages';
import {
  buildIndependentChunkPrompt,
  buildPreviousChapterSection,
  loadPreviousChapterContinuity,
} from 'src/services/ai/tasks/utils/context-builder';
import {
  CHUNK_REFERENCE_IDS,
  chunkReferenceNote,
} from 'src/services/library-query/chunk-reference-notes';
import { REPEAT_LOOKBACK_CHAPTERS } from 'src/services/library-query/repeated-passages';
import { APP_LOCALES } from 'src/models/locale';
import { useBooksStore } from 'src/stores/books';
import { useSettingsStore } from 'src/stores/settings';

/**
 * 站内翻译拿到的参考与外部 Agent 的翻译块是同一份：数据出自 library-query，
 * 每一项「是什么、怎么用」的说明出自 chunk-reference-notes（外部指南也用它）。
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

function character(
  id: string,
  name: string,
  translation: string,
  alias?: string,
): CharacterSetting {
  return {
    id,
    name,
    sex: undefined,
    description: `${translation}的设定说明`,
    speakingStyle: '',
    translation: { id: `ct-${id}`, translation, aiModelId: '' },
    aliases: alias
      ? [{ name: alias, translation: { id: `a-${id}`, translation: '卢克斯利亚', aiModelId: '' } }]
      : [],
  };
}

const LONG_LINE = '「あの日の約束を、わたしは決して忘れません」';
const LONG_LINE_TRANSLATION = '「那一天的约定，我绝不会忘记」';

function createBook(): Novel {
  const dialogue = Array.from({ length: 12 }, (_, i) =>
    paragraph(`d${i}`, `「台詞その${i}です」`, `「这是第${i}句台词。」`),
  );
  return {
    id: 'book-shared-refs',
    title: '共用参考测试书',
    targetLanguage: 'zh-CN',
    createdAt: now,
    lastEdited: now,
    terminologies: [],
    characterSettings: [
      character('aria', 'アリア・ルクスリア', '阿莉亚·卢克斯利亚', 'ルクスリア'),
      character('mira', 'ミラ・ルクスリア', '米拉·卢克斯利亚', 'ルクスリア'),
      character('yuzu', 'ユズ', '柚子'),
    ],
    volumes: [
      {
        id: 'v1',
        title: '',
        chapters: [
          chapter('c-inter', '間章　　森にて', '间章　　森林之中', []),
          chapter('c1', '第1話　出会い', '第1话　相遇', []),
          chapter('c2', '第2話　旅立ち', '第2话　启程', []),
          chapter('c3', '第3話　再会', '第3话　重逢', [
            ...dialogue,
            paragraph('old', LONG_LINE, LONG_LINE_TRANSLATION),
          ]),
          chapter('c-new', '間章　　玉座にて', '', [
            paragraph('n1', 'ルクスリアが来た。ユズも一緒だ。'),
            paragraph('n2', LONG_LINE),
          ]),
        ],
      },
    ],
  };
}

describe('两边共用的参考说明', () => {
  it('每一项参考在三种界面语言下都有说明；回看的章数取自实际的常量', () => {
    for (const id of CHUNK_REFERENCE_IDS) {
      for (const locale of APP_LOCALES) {
        expect(chunkReferenceNote(id, locale).length).toBeGreaterThan(4);
      }
      // 不给界面语言时是给模型读的简中
      expect(chunkReferenceNote(id)).toBe(chunkReferenceNote(id, 'zh-CN'));
    }
    expect(chunkReferenceNote('repeatedPassages')).toContain(`${REPEAT_LOOKBACK_CHAPTERS}`);
    expect(chunkReferenceNote('repeatedPassages')).not.toContain('{');
  });
});

describe('站内翻译开头的前文信息：与外部翻译块第一块给的参考一致', () => {
  it('带上少见标题形式的同类标题与前文译文的标点习惯', async () => {
    const book = createBook();
    const continuity = await loadPreviousChapterContinuity(book, 'c-new', 'zh-CN');
    // 最近 5 条里已经有間章时不重复给；这里把間章挤出最近几条再看
    expect(continuity.recentTitles.map((t) => t.original)).toContain('間章　　森にて');
    expect(continuity.similarTitles).toEqual([]);
    expect(continuity.styleHints).toMatchObject({ quotes: { '「」': 13 } });
    expect(continuity.tail.at(-1)).toEqual({
      original: LONG_LINE,
      translation: LONG_LINE_TRANSLATION,
    });

    const longer = createBook();
    const chapters = longer.volumes![0]!.chapters!;
    chapters.splice(
      4,
      0,
      chapter('c4', '第4話', '第4话', []),
      chapter('c5', '第5話', '第5话', []),
      chapter('c6', '第6話', '第6话', []),
    );
    const far = await loadPreviousChapterContinuity(longer, 'c-new', 'zh-CN');
    expect(far.recentTitles.map((t) => t.original)).not.toContain('間章　　森にて');
    expect(far.similarTitles).toEqual([
      { original: '間章　　森にて', translation: '间章　　森林之中' },
    ]);

    const farSection = buildPreviousChapterSection('第6话', far);
    expect(farSection).toContain(chunkReferenceNote('recentTitles'));
    expect(farSection).toContain(chunkReferenceNote('similarTitles'));
    expect(farSection).toContain('間章　　森にて → 间章　　森林之中');

    const section = buildPreviousChapterSection('第3话', continuity);
    expect(section).toContain(chunkReferenceNote('previousTail'));
    expect(section).toContain(chunkReferenceNote('styleHints'));
    expect(section).toContain('"「」":13');
  });

  it('前文译文太少、标题不是少见形式时不出现这两项', async () => {
    const book = createBook();
    const section = buildPreviousChapterSection(
      '第1话',
      await loadPreviousChapterContinuity(book, 'c2', 'zh-CN'),
    );
    expect(section).toContain(chunkReferenceNote('recentTitles'));
    expect(section).not.toContain(chunkReferenceNote('similarTitles'));
    expect(section).not.toContain(chunkReferenceNote('styleHints'));
  });

  it('找不到章节时没有可衔接的内容', async () => {
    expect(await loadPreviousChapterContinuity(createBook(), 'missing', 'zh-CN')).toEqual({
      recentTitles: [],
      similarTitles: [],
      tail: [],
      styleHints: null,
    });
  });
});

describe('站内翻译每一块的上下文：与外部翻译块给的参考一致', () => {
  const promptFor = (text: string, paragraphIds?: string[], chapterId: string | null = 'c-new') =>
    buildIndependentChunkPrompt(
      'translation',
      0,
      1,
      text,
      '',
      '',
      chapterId ?? undefined,
      undefined,
      'book-shared-refs',
      false,
      undefined,
      captureExecutionLanguages('zh-CN'),
      paragraphIds,
    );

  beforeEach(async () => {
    await useSettingsStore().loadSettings();
    await useBooksStore().loadBooks();
    await useBooksStore().addBook(createBook());
  });

  it('只靠共用的姓带出的角色另列为可能在场、不带说明；确定命中的照常列出', async () => {
    const prompt = await promptFor('ルクスリアが来た。ユズも一緒だ。');
    const note = chunkReferenceNote('ambiguousCharacters');
    expect(prompt).toContain(note);
    const ambiguousLine = prompt.split('\n').find((line) => line.includes(note)) ?? '';
    expect(ambiguousLine).toContain('アリア・ルクスリア → 阿莉亚·卢克斯利亚');
    expect(ambiguousLine).toContain('ミラ・ルクスリア → 米拉·卢克斯利亚');
    expect(ambiguousLine).toContain('ルクスリア');
    expect(prompt).toContain('ユズ → 柚子');
    expect(prompt).toContain('柚子的设定说明');
    expect(prompt).not.toContain('阿莉亚·卢克斯利亚的设定说明');
  });

  it('写出了只属于自己的名字时是确定命中，不再列为可能在场', async () => {
    const prompt = await promptFor('アリア・ルクスリアが来た。');
    expect(prompt).toContain('阿莉亚·卢克斯利亚的设定说明');
    expect(prompt).not.toContain('米拉·卢克斯利亚的设定说明');
  });

  it('本块里与前文同文的段落带出当时的译法', async () => {
    const prompt = await promptFor(`[ID: n2] 原文: ${LONG_LINE}`, ['n2']);
    expect(prompt).toContain(chunkReferenceNote('repeatedPassages'));
    expect(prompt).toContain(`[ID: n2] ${LONG_LINE_TRANSLATION}`);
  });

  it('没有同文的段落、不知道是哪些段落或哪一章时不出现这一项', async () => {
    const note = chunkReferenceNote('repeatedPassages');
    expect(await promptFor('ルクスリアが来た。ユズも一緒だ。', ['n1'])).not.toContain(note);
    expect(await promptFor(LONG_LINE)).not.toContain(note);
    expect(await promptFor(LONG_LINE, ['n2'], null)).not.toContain(note);
  });
});
