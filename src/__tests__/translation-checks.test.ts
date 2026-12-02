import { describe, expect, it, vi } from 'vitest';
import type { Chapter, CharacterSetting, Novel, Paragraph, Terminology } from 'src/models/novel';
import {
  MAX_REVIEW_HINTS,
  reviewChapterSubmission,
  reviewSubmittedTranslations,
} from 'src/services/agent-base/translation/translation-checks';
import * as textMatcher from 'src/utils/text-matcher';

function term(name: string, translation: string): Terminology {
  return { id: `t-${name}`, name, translation: { id: `tt-${name}`, translation, aiModelId: '' } };
}

function character(
  name: string,
  translation: string,
  aliases: Array<[string, string]> = [],
): CharacterSetting {
  return {
    id: `c-${name}`,
    name,
    sex: undefined,
    translation: { id: `ct-${name}`, translation, aiModelId: '' },
    aliases: aliases.map(([alias, aliasTranslation]) => ({
      name: alias,
      translation: { id: `a-${alias}`, translation: aliasTranslation, aiModelId: '' },
    })),
  };
}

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

const TERMS = [term('イビルズゲート', '邪恶之门'), term('月光石', '月光石／月之石')];
const CHARACTERS = [
  character('アリア・ルクスリア', '阿莉亚·卢克斯利亚', [['聖女', '圣女']]),
  character('ユズ', '柚子'),
];

/** 只校验一段：之前没有别的译文可以参照 */
function check(original: string, translation: string, language: 'zh-CN' | 'en-US' = 'zh-CN') {
  return reviewSubmittedTranslations([{ id: 'p1', original, translation }], {
    referenceParagraphs: [],
    language,
    terms: TERMS,
    characters: CHARACTERS,
  });
}

describe('提交译文时的机械校验（只提醒，不拦截）', () => {
  it('没有问题的译文不产生提示', () => {
    expect(
      check('「今夜は星がきれいですね」とアリアは言った。', '「今晚的星星真美呢」阿莉亚说道。'),
    ).toEqual([]);
    expect(check('◆◇◆', '◆◇◆')).toEqual([]);
    expect(check('遠くから鐘の音が響いてくる。', '远处传来钟声。')).toEqual([]);
  });

  it('原文的装饰符号、【】与重复的中黑点在译文里少了时提醒', () => {
    expect(check('大好き♡♡', '最喜欢了♡')).toEqual([
      'Paragraph p1: source symbol(s) missing in translation: ♡.',
    ]);
    expect(check('【朗報】帰ってきた◆', '好消息：回来了')).toEqual([
      'Paragraph p1: source symbol(s) missing in translation: ◆ 【】.',
    ]);
    // 重复的中黑点（傍点、停顿）要原样保留；人名里单个的中黑点换成间隔号是正常的
    expect(check('フィン(・・・)が来た。', '芬恩（……）来了。')).toEqual([
      'Paragraph p1: source symbol(s) missing in translation: ・・.',
    ]);
    expect(check('アリア・ルクスリアが来た。', '阿莉亚·卢克斯利亚来了。')).toEqual([]);
  });

  it('对白引号丢了，或与本章多数译文的写法不一致时提醒', () => {
    expect(check('「行こう」', '走吧')).toEqual([
      'Paragraph p1: the source has dialogue quotes (「」) but the translation has none.',
    ]);
    // 本章其余译文都保留「」：这一段改成了弯引号
    const kept = Array.from({ length: 4 }, (_, i) => paragraph(`k${i}`, '「はい」', '「是」'));
    expect(
      reviewSubmittedTranslations([{ id: 'p1', original: '「行こう」', translation: '“走吧”' }], {
        referenceParagraphs: kept,
        language: 'zh-CN',
        terms: [],
        characters: [],
      }),
    ).toEqual([
      'Paragraph p1: 「」 was changed to “”, while most translations in this chapter keep 「」.',
    ]);
    // 这本书的译文一贯用弯引号：不提醒，反过来保留了「」的那一段才提醒
    const curly = Array.from({ length: 4 }, (_, i) => paragraph(`c${i}`, '「はい」', '“是”'));
    const review = (translation: string) =>
      reviewSubmittedTranslations([{ id: 'p1', original: '「行こう」', translation }], {
        referenceParagraphs: curly,
        language: 'zh-CN',
        terms: [],
        characters: [],
      });
    expect(review('“走吧”')).toEqual([]);
    expect(review('「走吧」')).toEqual([
      'Paragraph p1: 「」 was kept, while most translations in this chapter use “”.',
    ]);
    // 之前没有译文可以参照时按内置规则（保留「」）
    expect(check('「行こう」', '“走吧”')).toEqual([
      'Paragraph p1: 「」 was changed to “”, while most translations in this chapter keep 「」.',
    ]);
    // 英文译文用英文引号是正常的，只在引号整个丢了时提醒
    expect(check('「行こう」', '"Let\'s go."', 'en-US')).toEqual([]);
    expect(check('「行こう」', 'Let us go.', 'en-US')).toHaveLength(1);
  });

  it('原文没有破折号、引号，译文凭空多出来时提醒', () => {
    expect(check('彼は立ち止まった。', '他停下了脚步——')).toEqual([
      'Paragraph p1: the translation adds a dash (——) the source does not have.',
    ]);
    expect(check('それは奇跡だった。', '那是“奇迹”。')).toEqual([
      'Paragraph p1: the translation adds quotation marks (“”) the source does not have.',
    ]);
    // 原文有破折号、拖长音或波浪线时，译文用破折号是正常的
    expect(check('彼は――立ち止まった。', '他——停下了脚步。')).toEqual([]);
    expect(check('えーーっ！', '诶——！')).toEqual([]);
    expect(check('きゃー！', '呀——！')).toEqual([]);
    expect(check('そうだね〜', '是呢——')).toEqual([]);
    // 片假名词里的长音不算拖长音
    expect(check('ゲートが開いた。', '门——开了。')).toHaveLength(1);
    // 英文译文按英文的习惯用破折号，不提醒；凭空加的引号仍然提醒
    expect(check('彼は立ち止まった。', 'He stopped—then turned.', 'en-US')).toEqual([]);
    expect(check('それは奇跡だった。', 'It was a "miracle".', 'en-US')).toEqual([
      'Paragraph p1: the translation adds quotation marks ("") the source does not have.',
    ]);
  });

  it('译文的引号、括号不成对时提醒；原文本身就不成对（跨段的对白）时不提醒', () => {
    expect(check('「行こう」と彼は言った。', '「走吧，他说。')).toEqual([
      'Paragraph p1: unbalanced 「」 in the translation.',
    ]);
    expect(check('「長い話になるが、', '「说来话长，')).toEqual([]);
  });

  it('译文里残留成串的假名时提醒', () => {
    expect(check('やっぱりユズちゃんは可愛い。', '果然ユズちゃん很可爱。')).toEqual([
      'Paragraph p1: kana left in the translation: ユズちゃん. name 「ユズ」 is in the source but its translation 「柚子」 is not in the translation.',
    ]);
    // 单个的「の」与颜文字里零星的假名不算
    expect(check('私の本。', '我の书。')).toEqual([]);
  });

  it('本段命中的术语、角色的译名（含别名、姓或名单独出现、多个候选）没有出现在译文里时提醒', () => {
    expect(check('イビルズゲートが開いた。', '恶魔之门打开了。')).toEqual([
      'Paragraph p1: term 「イビルズゲート」 is in the source but its translation 「邪恶之门」 is not in the translation.',
    ]);
    // 译法写了多个候选时出现其中一个即可
    expect(check('月光石が輝く。', '月之石在发光。')).toEqual([]);
    // 名单独出现：译名的对应部分出现即可
    expect(check('アリアは頷いた。', '阿莉亚点了点头。')).toEqual([]);
    expect(check('ルクスリア家の娘。', '卢克斯利亚家的女儿。')).toEqual([]);
    // 别名用别名的译法，也接受主名
    expect(check('聖女が来た。', '圣女来了。')).toEqual([]);
    expect(check('聖女が来た。', '阿莉亚来了。')).toEqual([]);
    expect(check('聖女が来た。', '巫女来了。')).toEqual([
      'Paragraph p1: name 「聖女」 is in the source but its translation 「圣女」 is not in the translation.',
    ]);
    // 还没有译名的条目不检查
    expect(
      reviewSubmittedTranslations(
        [{ id: 'p1', original: '魔導列車だ。', translation: '是火车。' }],
        {
          referenceParagraphs: [],
          language: 'zh-CN',
          terms: [term('魔導列車', '')],
          characters: [],
        },
      ),
    ).toEqual([]);
  });

  it('同一段的多个问题合成一行；提示多时只给前几条并说明省略了多少', () => {
    expect(check('「月光石だ♡」', '是月亮石')).toEqual([
      'Paragraph p1: source symbol(s) missing in translation: ♡. the source has dialogue quotes (「」) but the translation has none. term 「月光石」 is in the source but its translation 「月光石／月之石」 is not in the translation.',
    ]);
    const batch = Array.from({ length: MAX_REVIEW_HINTS + 5 }, (_, i) => ({
      id: `p${i}`,
      original: '彼は立ち止まった。',
      translation: '他停下了脚步——',
    }));
    const hints = reviewSubmittedTranslations(batch, {
      referenceParagraphs: [],
      language: 'zh-CN',
      terms: [],
      characters: [],
    });
    expect(hints).toHaveLength(MAX_REVIEW_HINTS + 1);
    expect(hints[MAX_REVIEW_HINTS]).toBe('5 more paragraph(s) have review hints (not listed).');
  });
});

describe('按章节校验一次提交（站内 add_translation_batch 与外部 submit_translations 共用）', () => {
  const now = new Date(0);
  const chapterOf = (id: string, content: Paragraph[]): Chapter => ({
    id,
    title: { original: id, translation: { id: `t-${id}`, translation: '', aiModelId: '' } },
    content,
    contentLoaded: true,
    createdAt: now,
    lastEdited: now,
  });
  /** 原文带「」、译文用弯引号的若干段 */
  const curly = (prefix: string, count: number) =>
    Array.from({ length: count }, (_, i) =>
      paragraph(`${prefix}${i}`, `「台詞${i}」`, `“台词${i}”`),
    );
  const bookOf = (
    chapters: Chapter[],
  ): Pick<Novel, 'volumes' | 'terminologies' | 'characterSettings'> => ({
    volumes: [{ id: 'v', title: '', chapters }],
    terminologies: TERMS,
    characterSettings: CHARACTERS,
  });
  const KEPT = { id: 'new1', original: '「はい」', translation: '「是」' };

  it('引号写法参照本章里这次提交之外的已有译文', async () => {
    const current = chapterOf('c2', [...curly('p', 25), paragraph('new1', '「はい」')]);
    const hints = await reviewChapterSubmission({
      book: bookOf([current]),
      chapter: current,
      chapterParagraphs: current.content!,
      batch: [KEPT],
      language: 'zh-CN',
    });
    expect(hints).toHaveLength(1);
    expect(hints[0]).toContain('Paragraph new1');
    expect(hints[0]).toContain('most translations in this chapter use “”');
  });

  it('本章的译文还少时再参照上一章；这次提交的段落自己不算参照', async () => {
    const previous = chapterOf('c1', curly('q', 25));
    // 本章里只有这次提交的这一段有译文（写入之后再校验的情形）
    const current = chapterOf('c2', [paragraph('new1', '「はい」', '「是」')]);
    const input = {
      chapter: current,
      chapterParagraphs: current.content!,
      batch: [KEPT],
      language: 'zh-CN' as const,
    };
    const withPrevious = await reviewChapterSubmission({
      ...input,
      book: bookOf([previous, current]),
    });
    expect(withPrevious[0]).toContain('most translations in this chapter use “”');
    // 没有上一章、本章也没有别的译文：没有可参照的，按内置规则（保留「」）不提示
    expect(await reviewChapterSubmission({ ...input, book: bookOf([current]) })).toEqual([]);
  });

  it('调用方自己强制保留原文引号时（站内）不比较引号写法，也不去读参照的译文', async () => {
    const current = chapterOf('c2', [...curly('p', 25), paragraph('new1', '「はい」')]);
    expect(
      await reviewChapterSubmission({
        book: bookOf([current]),
        chapter: current,
        chapterParagraphs: current.content!,
        batch: [KEPT, { id: 'new2', original: '彼は頷いた。', translation: '他——点了点头。' }],
        language: 'zh-CN',
        quotesEnforced: true,
      }),
    ).toEqual([expect.stringMatching(/^Paragraph new2: .*adds a dash/)]);
  });

  it('不知道是哪一章时只做不需要参照的校验；命中的译名没用上照常提示', async () => {
    const hints = await reviewChapterSubmission({
      book: bookOf([]),
      chapter: undefined,
      chapterParagraphs: [],
      batch: [{ id: 'p1', original: '月光石が輝いた。', translation: '宝石闪耀着。' }],
      language: 'zh-CN',
    });
    expect(hints).toHaveLength(1);
    expect(hints[0]).toContain('月光石');
  });

  it('校验本身出错时返回空列表：译文已经通过，不能让提交看起来失败', async () => {
    const spy = vi.spyOn(textMatcher, 'findUniqueTermsInText').mockImplementation(() => {
      throw new Error('boom');
    });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      expect(
        await reviewChapterSubmission({
          book: bookOf([]),
          chapter: undefined,
          chapterParagraphs: [],
          batch: [{ id: 'p1', original: '月光石が輝いた。', translation: '宝石闪耀着。' }],
          language: 'zh-CN',
        }),
      ).toEqual([]);
    } finally {
      spy.mockRestore();
      warn.mockRestore();
    }
  });
});
