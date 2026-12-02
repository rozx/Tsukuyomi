import './setup';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Chapter, Novel, Paragraph } from 'src/models/novel';
import {
  collectChunkEntities,
  collectPreviousChapterTail,
  collectRecentChapterTitles,
  collectSimilarChapterTitles,
  collectTitleReferences,
  collectTranslatedBefore,
  findBookEntitiesInText,
  listChaptersBefore,
} from 'src/services/agent-base/chunk/chunk-context';
import { BookService } from 'src/services/book-service';
import { useBooksStore } from 'src/stores/books';
import { useSettingsStore } from 'src/stores/settings';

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
  const now = new Date(0);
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

const chapters = [
  chapter('c1', '１話', '１话', [paragraph('a1', '一。', '一。')]),
  chapter('c2', '２話', '', [paragraph('b1', '二。')]),
  chapter('c3', '３話', '３话', [
    paragraph('d1', '最初。', '开头。'),
    paragraph('d2', ''),
    paragraph('d3', '未訳。'),
    paragraph('d4', '「また明日」', '「明天见」'),
    paragraph('d5', '---', '---'),
  ]),
  chapter('c4', '４話', '', [paragraph('e1', '朝。')]),
];
const book: Pick<Novel, 'volumes' | 'terminologies' | 'characterSettings'> = {
  volumes: [
    { id: 'v1', title: '', chapters: chapters.slice(0, 2) },
    { id: 'v2', title: '', chapters: chapters.slice(2) },
  ],
  terminologies: [
    { id: 't1', name: '月光石', translation: { id: 'x', translation: '月光石', aiModelId: '' } },
    {
      id: 't2',
      name: 'エロ聖女',
      translation: { id: 'y', translation: '色情圣女', aiModelId: '' },
    },
  ],
  characterSettings: [
    {
      id: 'ch1',
      name: '月岡 優',
      sex: undefined,
      translation: { id: 'z', translation: '月冈优', aiModelId: '' },
      aliases: [],
    },
  ],
};

describe('翻译块上下文（站内翻译与外部工具共用）', () => {
  beforeEach(async () => {
    await useSettingsStore().loadSettings();
    await useBooksStore().loadBooks();
  });

  it('找出原文涉及的术语与角色：确切命中与「可能相关」分开', () => {
    const entities = collectChunkEntities(book, '優さんは月光石を持つエロ性女に会った。');
    expect(entities.terms.map((term) => term.name)).toEqual(['月光石']);
    expect(entities.characters.map((char) => char.name)).toEqual(['月岡 優']);
    expect(entities.nearTerms.map((match) => [match.item.name, match.matchedText])).toEqual([
      ['エロ聖女', 'エロ性女'],
    ]);
    expect(entities.nearCharacters).toEqual([]);
  });

  it('取某处之前的已译段落：跳过空段落、未译段落和只有符号的段落，保持阅读顺序', () => {
    const paragraphs = chapters[2]!.content!;
    expect(
      collectTranslatedBefore(paragraphs, paragraphs.length, 3, 'zh-CN').map((p) => [
        p.index,
        p.id,
        p.translation,
      ]),
    ).toEqual([
      [0, 'd1', '开头。'],
      [3, 'd4', '「明天见」'],
    ]);
    expect(collectTranslatedBefore(paragraphs, 3, 3, 'zh-CN').map((p) => p.id)).toEqual(['d1']);
    expect(collectTranslatedBefore(paragraphs, paragraphs.length, 0, 'zh-CN')).toEqual([]);
  });

  it('跨卷按顺序找出之前的章节，并取最近几章已有译名的标题', () => {
    const before = listChaptersBefore(book, 'c4');
    expect(before.map((ch) => ch.id)).toEqual(['c1', 'c2', 'c3']);
    expect(listChaptersBefore(book, 'c1')).toEqual([]);
    expect(listChaptersBefore(book, 'missing')).toEqual([]);
    // 没有译名的标题不作为格式参考
    expect(
      collectRecentChapterTitles(before, 'zh-CN').map((title) => [
        title.original,
        title.translation,
      ]),
    ).toEqual([
      ['１話', '１话'],
      ['３話', '３话'],
    ]);
  });

  it('最近几章的标题可以指定条数：外部 Agent 的翻译块只带 3 条，站内仍是 5 条', () => {
    const many = Array.from({ length: 7 }, (_, i) =>
      chapter(`n${i}`, `第${i + 1}話`, `第${i + 1}话`, []),
    );
    expect(collectRecentChapterTitles(many, 'zh-CN').map((t) => t.original)).toEqual([
      '第3話',
      '第4話',
      '第5話',
      '第6話',
      '第7話',
    ]);
    expect(collectRecentChapterTitles(many, 'zh-CN', 3).map((t) => t.original)).toEqual([
      '第5話',
      '第6話',
      '第7話',
    ]);
  });

  it('标题参考一次取齐：最近几章的标题，加上本章标题是少见形式时的同类标题（站内与外部共用）', () => {
    const history = [
      chapter('r1', '間章　　森にて', '间章　　森林之中', []),
      chapter('r2', '第1話', '第1话', []),
      chapter('r3', '第2話', '第2话', []),
      chapter('r4', '第3話', '第3话', []),
    ];
    const current = chapter('r5', '間章　　玉座にて', '', []);
    const titled: Pick<Novel, 'volumes'> = {
      volumes: [{ id: 'v', title: '', chapters: [...history, current] }],
    };
    const refs = collectTitleReferences(titled, current, 'zh-CN', 3);
    expect(refs.recent.map((t) => t.original)).toEqual(['第1話', '第2話', '第3話']);
    expect(refs.similar.map((t) => [t.original, t.translation])).toEqual([
      ['間章　　森にて', '间章　　森林之中'],
    ]);
    // 不指定条数时是 5 条：間章已经在最近几章里，不再重复给
    const wide = collectTitleReferences(titled, current, 'zh-CN');
    expect(wide.recent).toHaveLength(4);
    expect(wide.similar).toEqual([]);
    // 全书第一章没有参考
    expect(collectTitleReferences(titled, history[0]!, 'zh-CN')).toEqual({
      recent: [],
      similar: [],
    });
  });

  describe('同类标题：本章标题不是最近几章的那种形式时，找之前同一形式的已译标题', () => {
    const history = [
      chapter('s1', '第1話　出会い', '第1话　相遇', []),
      chapter('s2', '間章　　馬車にて', '间章　　马车之中', []),
      chapter('s3', '番外編　　未訳の話', '', []),
      chapter('s4', '【幕間１】　茶会', '【幕间１】　茶会', []),
      chapter('s5', '間章　　森にて', '间章　　森林之中', []),
      chapter('s6', '間章　　城にて', '间章　　城中', []),
      chapter('s7', '第47話　旅立ち', '第47话　启程', []),
      chapter('s8', '第四十八話　再会', '第四十八话　重逢', []),
      chapter('s9', '第49話　決意', '第49话　决意', []),
    ];
    const similar = (title: string, recentCount = 3) =>
      collectSimilarChapterTitles(
        history,
        title,
        collectRecentChapterTitles(history, 'zh-CN', recentCount),
        'zh-CN',
      ).map((t) => t.original);

    it('間章、番外編这类少见的形式：取最近的两条同类已译标题，按阅读顺序', () => {
      expect(similar('間章　　玉座にて')).toEqual(['間章　　森にて', '間章　　城にて']);
      // 括号与编号不影响归类
      expect(similar('【幕間２】　夜会')).toEqual(['【幕間１】　茶会']);
    });

    it('最近几章里已经有同类标题时不再重复给', () => {
      expect(similar('第50話　出発')).toEqual([]);
      // 汉字数字与阿拉伯数字的编号是同一类
      expect(similar('第五十話　出発')).toEqual([]);
      // 回看的条数够多、已经看得到間章时也不重复
      expect(similar('間章　　玉座にて', 5)).toEqual([]);
    });

    it('之前没有同类的已译标题，或标题没有可归类的开头时为空', () => {
      // 之前的番外編还没有译名
      expect(similar('番外編　　後方腕組みカプ厨')).toEqual([]);
      expect(similar('プロローグ')).toEqual([]);
      expect(similar('◆◇◆')).toEqual([]);
      expect(similar('')).toEqual([]);
    });
  });

  it('只靠与别的角色共用的名字或别名命中的角色单独标出，并给出命中的写法', () => {
    const family: Pick<Novel, 'terminologies' | 'characterSettings'> = {
      terminologies: [],
      characterSettings: [
        ['aria', 'アリア・ルクスリア', ['聖女']],
        ['alisha', 'アリーシャ・ルクスリア', ['王女']],
        ['astrea', 'アストレア・ルクスリア', ['王女']],
        ['yuzu', 'ユズ', []],
      ].map(([id, name, aliases]) => ({
        id: id as string,
        name: name as string,
        sex: undefined,
        translation: { id: `t-${id as string}`, translation: '', aiModelId: '' },
        aliases: (aliases as string[]).map((alias) => ({
          name: alias,
          translation: { id: `a-${alias}`, translation: '', aiModelId: '' },
        })),
      })),
    };
    // 「ルクスリア」是三个人共用的姓：只有アリア另有自己的名字出现
    const shared = collectChunkEntities(family, 'アリアはルクスリア家の娘だ。').sharedNameOnly;
    expect([...shared.entries()]).toEqual([
      ['alisha', ['ルクスリア']],
      ['astrea', ['ルクスリア']],
    ]);
    // 共用的别名同理；谁都没有自己的写法出现时全部标出
    const title = collectChunkEntities(family, '王女が来た。');
    expect(title.characters.map((c) => c.id).sort()).toEqual(['alisha', 'astrea']);
    expect([...title.sharedNameOnly.keys()].sort()).toEqual(['alisha', 'astrea']);
    // 各自的名字都出现时不标
    expect(collectChunkEntities(family, 'アリアとアリーシャとユズ。').sharedNameOnly.size).toBe(0);
  });

  it('上一章末尾的已译段落；上一章不存在、没有译文或条数为 0 时为空', async () => {
    const tail = await collectPreviousChapterTail(chapters[2], 1, 'zh-CN');
    expect(tail?.title).toMatchObject({ original: '３話', translation: '３话' });
    expect(tail?.paragraphs.map((p) => p.id)).toEqual(['d4']);
    expect(await collectPreviousChapterTail(chapters[1], 3, 'zh-CN')).toBeNull();
    expect(await collectPreviousChapterTail(undefined, 3, 'zh-CN')).toBeNull();
    expect(await collectPreviousChapterTail(chapters[2], 0, 'zh-CN')).toBeNull();
  });
});

describe('按书籍 ID 找出一段文字涉及的术语与角色（术语翻译的参考）', () => {
  const stored = {
    ...book,
    id: 'entities-book',
    title: '书',
    createdAt: new Date(0),
    lastEdited: new Date(0),
  } as Novel;

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('书在书库里：只给确切命中的术语与角色，不读存储', async () => {
    await useBooksStore().addBook(stored);
    const load = vi.spyOn(BookService, 'getBookById');
    const found = await findBookEntitiesInText(
      'entities-book',
      '優さんは月光石を持つエロ性女に会った。',
    );
    expect(found?.terms.map((term) => term.name)).toEqual(['月光石']);
    expect(found?.characters.map((character) => character.name)).toEqual(['月岡 優']);
    expect(load).not.toHaveBeenCalled();
  });

  it('书不在书库里时从存储读（不带正文）', async () => {
    const load = vi.spyOn(BookService, 'getBookById').mockResolvedValue(stored);
    const found = await findBookEntitiesInText('entities-book', '月光石');
    expect(found?.terms.map((term) => term.name)).toEqual(['月光石']);
    expect(found?.characters).toEqual([]);
    expect(load).toHaveBeenCalledWith('entities-book', false);
  });

  it('书不存在时为 null', async () => {
    expect(await findBookEntitiesInText('missing-book', '月光石')).toBeNull();
  });
});
