import { describe, expect, it } from 'vitest';
import type { Memory } from 'src/models/memory';
import {
  calculateEntityEvidence,
  calculateQueryOverlap,
  findChapterTitleMention,
  findSourcePhraseMatch,
} from 'src/services/memory-evidence';

function makeMemory(overrides: Partial<Memory> = {}): Memory {
  return {
    id: overrides.id ?? 'm1',
    bookId: 'b1',
    content: overrides.content ?? '',
    summary: overrides.summary ?? '',
    createdAt: 0,
    lastAccessedAt: 0,
  };
}

const phrase = (memory: Memory, text: string | undefined, entityNames: string[] = []) =>
  findSourcePhraseMatch(memory, text, entityNames)?.phrase ?? null;

describe('findSourcePhraseMatch：记忆里单独写出的原文写法出现在原文里', () => {
  it('摘要里单独写出的原文词出现在原文里即命中，不要求分词', () => {
    const bride = makeMemory({ summary: 'お嫁さん 统一译作「老婆」' });
    expect(findSourcePhraseMatch(bride, '新しいお嫁さんが来た。')).toEqual({
      phrase: 'お嫁さん',
      length: 4,
      field: 'summary',
    });
    const news = makeMemory({ summary: '弹幕标题【朗報】译作【好消息】' });
    expect(phrase(news, '【朗報・速報】帰ってきた。')).toBe('朗報');
    expect(phrase(bride, '今日は晴れている。')).toBeNull();
  });

  it('正文里单独写出的写法同样命中：原文写法没写进摘要的翻译约定', () => {
    const honorific = makeMemory({
      summary: '敬称与称呼的翻译约定',
      content: 'ヴァシリ殿 → 瓦西里阁下；アリア様 → 阿莉亚大人。',
    });
    expect(findSourcePhraseMatch(honorific, '「ヴァシリ殿、もう一本お願いします」')).toEqual({
      phrase: 'ヴァシリ殿',
      length: 5,
      field: 'content',
    });
    const pov = makeMemory({ summary: '视角切换标记', content: '《別視点》→《另一视角》' });
    expect(phrase(pov, '《別視点》\nあの新人が来てから一月になる。')).toBe('別視点');
  });

  it('正文里的写法至少三个字：两个字的词在中日文里同形的太多', () => {
    const memory = makeMemory({ summary: '称呼', content: '様 → 大人；先生 → 老师' });
    expect(phrase(memory, '大人になった先生が笑う。')).toBeNull();
    // 摘要是检索用的标题，两个字也算
    expect(phrase(makeMemory({ summary: '王国 的称呼' }), '王国の騎士')).toBe('王国');
  });

  it('要整段出现：连在一起写的说明文字不会被拆开去碰原文', () => {
    expect(phrase(makeMemory({ summary: '王国的称呼约定' }), '王国の騎士が来た。')).toBeNull();
    const prose = makeMemory({ summary: '梗概', content: '主角在王国的騎士団里长大' });
    expect(phrase(prose, '王国の騎士団が来た。')).toBeNull();
  });

  it('夹在说明文字里的片假名词单独拿出来比对：中文里不会出现片假名', () => {
    const ranks = makeMemory({
      summary: '冒险者等级',
      content: '最低一级的ホワイト译作纯白级，往上是アイアン。',
    });
    expect(phrase(ranks, '最初は皆さんホワイトクラスからです')).toBe('ホワイト');
    // 不到三个字的片假名不拿出来
    const short = makeMemory({ summary: '备注', content: '主角的口头禅是マジ的变体' });
    expect(phrase(short, 'マジで言ってるのか')).toBeNull();
  });

  it('片假名词只从原文里一个片假名词的开头比对，不从更长的词中间切出一段', () => {
    const school = makeMemory({ summary: '学院', content: 'Aクラス → A班' });
    expect(phrase(school, 'ホワイトクラスからの出発')).toBeNull();
    expect(phrase(school, '隣のクラスの生徒')).toBe('クラス');
    const silver = makeMemory({ summary: '等级', content: 'シルバー（白银级）' });
    expect(phrase(silver, 'シルバーランク以上になると')).toBe('シルバー');
  });

  it('本块命中的术语与角色名本身不算：它们已经由术语表带出', () => {
    const plot = makeMemory({ summary: '剧情梗概', content: 'アリア（阿莉亚）离开了王都。' });
    expect(phrase(plot, 'アリアは剣を抜いた。', ['アリア'])).toBeNull();
    // 名称的一部分也不算
    const guild = makeMemory({ summary: '备注', content: 'ギルド（公会）的规矩' });
    expect(phrase(guild, '冒険者ギルドの受付', ['冒険者ギルド'])).toBeNull();
    // 比名称更长的写法（带敬称）照常命中
    const honorific = makeMemory({ summary: '敬称', content: 'アリア様 → 阿莉亚大人' });
    expect(phrase(honorific, 'アリア様、お待ちください', ['アリア'])).toBe('アリア様');
  });

  it('几处都命中时取最长的写法，同样长时优先摘要', () => {
    const monster = makeMemory({
      summary: '魔物名称',
      content: 'ゴブリン → 哥布林；ゴブリンシャーマン → 哥布林萨满',
    });
    expect(phrase(monster, 'ゴブリンシャーマンを先に潰す')).toBe('ゴブリンシャーマン');
    const both = makeMemory({ summary: 'オーク 译作兽人', content: 'オーク → 兽人' });
    expect(findSourcePhraseMatch(both, 'オークが五体')?.field).toBe('summary');
  });

  it('摘要里单独写出的重复符号按「同一个符号连写」匹配，不计个数', () => {
    const dots = makeMemory({ summary: '傍点写法 (・・) 保留在译名后' });
    expect(phrase(dots, 'フィン(・・・)が笑った。')).toBe('・・');
    expect(phrase(dots, 'アリシア・ラ・アエラス')).toBeNull();
    // 夹在文字中间的符号是摘要自己的标点；正文里的符号也不比对
    expect(phrase(makeMemory({ summary: '角色口吻——景胜' }), 'そう——だったのか。')).toBeNull();
    const punctuation = makeMemory({ summary: '标点', content: '「――」译作「——」' });
    expect(phrase(punctuation, '――オークが五体。')).toBeNull();
  });

  it('韩文与中日文一样按连续片段比对', () => {
    const honorific = makeMemory({ summary: '称呼', content: '아가씨 → 大小姐' });
    expect(phrase(honorific, '아가씨가 웃었다.')).toBe('아가씨');
  });

  it('单个字、西文单词、空输入都不命中', () => {
    expect(phrase(makeMemory({ summary: '姉 的译法' }), '姉が来た。')).toBeNull();
    expect(phrase(makeMemory({ summary: 'use the honorific' }), 'the end of use')).toBeNull();
    expect(phrase(makeMemory({ summary: 'お嫁さん' }), undefined)).toBeNull();
    expect(phrase(makeMemory({ summary: '', content: '' }), 'お嫁さん')).toBeNull();
  });
});

describe('findChapterTitleMention：记忆里写着本章的标题', () => {
  it('原文标题或译名整行出现在记忆里即命中，不分大小写', () => {
    const recap = makeMemory({ summary: '第44話 銀の盾 的梗概', content: '银之盾登场。' });
    expect(findChapterTitleMention(recap, '第44話 銀の盾\n第44话 银之盾')).toBe('第44話 銀の盾');
    const english = makeMemory({ summary: 'Recap', content: 'The Silver Shield arrives.' });
    expect(findChapterTitleMention(english, '第44話\nthe silver shield')).toBe('the silver shield');
  });

  it('只做整行比对：相近的章节号对不上', () => {
    const other = makeMemory({ summary: '第五百一十六话梗概：商队遇袭' });
    expect(findChapterTitleMention(other, '第五百一十话')).toBeNull();
  });

  it('太短的标题、空标题不比对', () => {
    const memory = makeMemory({ summary: '序章的铺垫', content: '序' });
    expect(findChapterTitleMention(memory, '序章')).toBeNull();
    expect(findChapterTitleMention(memory, undefined)).toBeNull();
    expect(findChapterTitleMention(memory, '  \n')).toBeNull();
  });
});

describe('calculateEntityEvidence：记忆提到本块出现的术语与角色', () => {
  const memories = [
    makeMemory({ id: 'about', summary: '瓦西里的身份与口吻', content: '退役的老骑士。' }),
    makeMemory({ id: 'mention', summary: '匿名信', content: '有人警告瓦西里不要追查旧案。' }),
    makeMemory({ id: 'hero-1', summary: '雷因的故乡', content: '村子被烧毁。' }),
    makeMemory({ id: 'hero-2', summary: '雷因的噩梦', content: '梦见故乡。' }),
    makeMemory({ id: 'hero-3', summary: '雷因的魔力', content: '远超常人。' }),
    makeMemory({ id: 'hero-4', summary: '雷因登记为冒险者', content: '由米娜办理。' }),
    makeMemory({ id: 'other', summary: '收获祭的习俗', content: '放河灯。' }),
  ];

  it('摘要提到的比只在正文提到的强；没提到的为 0', () => {
    const [about, mention, , , , , other] = calculateEntityEvidence(memories, [
      { name: 'ヴァシリ', alternates: ['瓦西里'] },
    ]);
    expect(about).toBeGreaterThan(mention!);
    expect(mention).toBeGreaterThan(0);
    expect(other).toBe(0);
  });

  it('很多记忆都提到的角色（主角）区分度低，单凭它得分很低', () => {
    const scores = calculateEntityEvidence(memories, [
      { name: 'ヴァシリ', alternates: ['瓦西里'] },
      { name: 'レイン', alternates: ['雷因'] },
    ]);
    const byId = new Map(memories.map((memory, index) => [memory.id, scores[index]!]));
    expect(byId.get('about')!).toBeGreaterThan(byId.get('hero-1')! * 1.2);
  });

  it('原名、译名、别名算同一个条目，不重复计分', () => {
    const both = makeMemory({ id: 'both', summary: 'ヴァシリ（瓦西里）的口吻' });
    const single = makeMemory({ id: 'single', summary: '瓦西里的口吻' });
    const filler = makeMemory({ id: 'filler', summary: '无关' });
    const [a, b] = calculateEntityEvidence(
      [both, single, filler],
      [{ name: 'ヴァシリ', alternates: ['瓦西里'] }],
    );
    expect(a).toBe(b);
  });

  it('多个条目的得分相加；空输入返回全 0', () => {
    const pool = [
      makeMemory({ id: 'pair', summary: '加尔德与赛莉丝是青梅竹马' }),
      makeMemory({ id: 'one', summary: '赛莉丝家族的诅咒' }),
      makeMemory({ id: 'none', summary: '毒沼的生态' }),
    ];
    const entities = [
      { name: 'ガルド', alternates: ['加尔德'] },
      { name: 'セリス', alternates: ['赛莉丝'] },
    ];
    const [pair, one, none] = calculateEntityEvidence(pool, entities);
    expect(pair).toBeGreaterThan(one!);
    expect(none).toBe(0);
    expect(calculateEntityEvidence(pool, [])).toEqual([0, 0, 0]);
    expect(calculateEntityEvidence([], entities)).toEqual([]);
  });

  it('只有一条记忆时提到即满分，不因为没有对照而归零', () => {
    const [only] = calculateEntityEvidence(
      [makeMemory({ summary: '瓦西里的口吻' })],
      [{ name: 'ヴァシリ', alternates: ['瓦西里'] }],
    );
    expect(only).toBe(1);
  });
});

describe('calculateQueryOverlap：搜索查询与记忆文本的字面重合', () => {
  const pool = [
    makeMemory({ id: 'clone', summary: '分身术的代价与记忆回流', content: '分身死亡时记忆回流。' }),
    makeMemory({ id: 'mana', summary: '雷因的魔力总量异常', content: '能同时维持多个分身。' }),
    makeMemory({ id: 'inn', summary: '同住一家旅店', content: '老板娘一直误会他们是一对。' }),
    makeMemory({ id: 'money', summary: '货币单位与换算', content: '1 金币 = 100 银币。' }),
    makeMemory({ id: 'other', summary: '收获祭的习俗', content: '放河灯。' }),
  ];
  const overlap = (query: string) => {
    const scores = calculateQueryOverlap(pool, query);
    return new Map(pool.map((memory, index) => [memory.id, scores[index]!]));
  };

  it('自然语言提问只要有一个少见的词对上就有分：不要求整句连续出现', () => {
    const scores = overlap('分身死了会怎么样');
    expect(scores.get('clone')!).toBeGreaterThanOrEqual(0.3);
    expect(scores.get('other')).toBe(0);
  });

  it('摘要里对上的比只在正文里对上的分高', () => {
    const scores = overlap('分身死了会怎么样');
    expect(scores.get('clone')!).toBeGreaterThan(scores.get('mana')!);
    expect(scores.get('mana')!).toBeGreaterThan(0);
  });

  it('对上的词越多分越高，整句都对上接近满分', () => {
    const scores = overlap('金币银币怎么换算');
    expect(scores.get('money')!).toBeGreaterThan(0.5);
    const exact = calculateQueryOverlap(pool, '货币单位与换算');
    expect(exact[3]).toBeCloseTo(1, 5);
  });

  it('西文按单词比对，不分大小写；全角字母按半角算', () => {
    const memories = [
      makeMemory({ summary: 'Holy Lance 译作圣光枪' }),
      makeMemory({ summary: '无关' }),
    ];
    expect(calculateQueryOverlap(memories, 'holy lance')[0]).toBeCloseTo(1, 5);
    expect(calculateQueryOverlap(memories, 'ＨＯＬＹ')[0]).toBeGreaterThan(0.9);
    expect(calculateQueryOverlap(memories, 'holy lance')[1]).toBe(0);
  });

  it('很多记忆都有的词权重低：查询里另有少见的词时，只对上常见词的记忆得分很低', () => {
    const memories = [
      ...Array.from({ length: 30 }, (_, index) =>
        makeMemory({ id: `m${index}`, summary: `雷因的第${index}件事` }),
      ),
      makeMemory({ id: 'target', summary: '雷因的分身术' }),
    ];
    const scores = calculateQueryOverlap(memories, '雷因 分身');
    expect(scores[30]).toBeCloseTo(1, 5);
    expect(scores[0]!).toBeLessThan(0.3);
  });

  it('空查询与空记忆返回 0', () => {
    expect(calculateQueryOverlap(pool, '  ')).toEqual([0, 0, 0, 0, 0]);
    expect(calculateQueryOverlap(pool, undefined)).toEqual([0, 0, 0, 0, 0]);
    expect(calculateQueryOverlap([], '分身')).toEqual([]);
  });
});
