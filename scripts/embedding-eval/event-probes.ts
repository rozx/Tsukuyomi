import type { ChapterSearchDiagnostics } from 'src/services/chapter-embedding-service';

// 合成原文和梗概仅用于事件对照。让动作相似的片段拥有不同的施事和对象。
const dragonQuery = '巨龙吞人';
const rescueQuery = '少女亲眼看着保护自己的分身被巨龙一口吞掉';
const dragonPair = [
  {
    id: 'prologue',
    title: '序章',
    opening: '少女を守るため、青年は自分の分身を橋の上に残した。',
    previous:
      '足場が崩れ、分身は宙に投げ出された。巨大な竜が翼を広げ、真下で大きな口を開けていた。',
    fragment: '次の瞬間、そいつは彼を頭から丸ごと呑み込んでいた。辺りは真っ暗になった。',
    next: '橋の端で一部始終を見ていた少女は、助けを求めて叫んだ。',
    summary: '少女をかばった分身が、彼女の目の前で大きな竜に呑み込まれる。',
  },
  {
    id: '57',
    title: '隠し場所',
    previous: '検問を抜けると、少女は苦しそうに胸を押さえた。僕は慌てて彼女の背中をさすった。',
    fragment: '少女の喉が蠕動した。涙を拭った彼女から、僕は小さな包みを受け取った。',
    next: '中には青い指輪と小さな水晶玉があった。見つからないように呑み込んで運んだらしい。',
    summary: '検問を通るために指輪と水晶玉を呑み込んだ少女が、それを吐き出して仲間に渡す。',
  },
] as const;

type Scene = [string, string, string, string];
export const eventScenes: Scene[] = [
  ...dragonPair.map(
    (s): Scene => [
      s.id,
      s.title,
      ['opening' in s ? s.opening : '', s.previous, s.fragment, s.next].filter(Boolean).join('\n'),
      s.summary,
    ],
  ),
  [
    '58',
    '青い光',
    '検問で取り上げられないよう、彼女は水晶玉を呑み込み、川を渡ってから吐き出して仲間に渡したのだ。',
    '少女が体内に隠して運んだ水晶玉の由来を聞く。',
  ],
  [
    '33',
    '追放案件',
    '評議会は彼を反逆の罪で告発した。審理の末に有罪が宣告され、街からの追放が決まった。',
    '議会が被告に有罪判決を下し、追放を命じる。',
  ],
  [
    '65',
    '騎士の行方',
    '追放された騎士が今どこで暮らしているのか、誰も知らなかった。',
    '過去に追放された騎士の消息を尋ねる。',
  ],
  ['22', '救出', '俺は分身を盾にして、怪物の爪から少女を守った。', '分身が少女を守る。'],
  [
    '18',
    '森の怪物',
    '一つ目の巨人が大きな口を開いた。少女を抱えてその場から逃げた。',
    '巨人から少女を救う。',
  ],
  [
    '28',
    '足止め',
    '洞窟で何体もの分身が怪物を取り囲んだ。俺は分身にその相手を任せて出口へ走った。',
    '分身が怪物の注意を引く。',
  ],
];

interface EventProbe {
  query: string;
  limit?: number;
  target: string | null;
  watch: string[];
}

export const eventProbes: EventProbe[] = [
  { query: dragonQuery, target: dragonPair[0].id, watch: dragonPair.map((s) => s.id) },
  { query: rescueQuery, limit: 5, target: 'prologue', watch: ['prologue', '57'] },
  { query: '被指控有罪、放逐审判', target: '33', watch: ['33', '65'] },
  { query: '分身被怪物一口吞下', target: null, watch: ['22', '18', '28'] },
];

interface EventResult {
  ids: string[];
  diagnostics: ChapterSearchDiagnostics;
  ms: number;
}

/** 正反问句可能都找到了同一场景，方向只在指定的目标章上判定。 */
export function directionVerdict(
  result: Pick<EventResult, 'ids' | 'diagnostics'>,
  target: string,
  expected: 'forward' | 'reverse',
) {
  const index = result.ids.indexOf(target);
  if (index < 0) return { rank: null, verdict: 'missing' };
  const actual = result.diagnostics.ranks[index]?.direction;
  const rank = index + 1;
  if (!actual || actual === 'unclear') return { rank, verdict: 'unclear' };
  return { rank, verdict: actual === expected ? 'correct' : 'wrong' };
}

/** 只比较同一摘要来源的两次排序。未返回的章节没有名次，未知目标不判对错。 */
export function compareEvent(probe: EventProbe, baseline: EventResult, reranked: EventResult) {
  function describe(result: EventResult) {
    const ranks: Record<string, number | null> = {};
    for (const id of probe.watch) {
      const index = result.ids.indexOf(id);
      ranks[id] = index < 0 ? null : index + 1;
    }
    return {
      ...result,
      ranks,
      top1: probe.target === null ? null : result.ids[0] === probe.target,
    };
  }
  const before = describe(baseline);
  const after = describe(reranked);
  return {
    query: probe.query,
    limit: probe.limit ?? 20,
    target: probe.target,
    before,
    after,
    lostFirst: before.top1 === null ? null : before.top1 && !after.top1,
  };
}

/** 固定两个合成片段，隔离候选筛选和排名融合。logit 仅在同一对内部比较。 */
export async function measureDragonPair(
  predict: (query: string, passages: string[]) => Promise<number[] | null>,
  query = dragonQuery,
) {
  const variants = [
    { input: 'fragment', texts: dragonPair.map((s) => s.fragment) },
    {
      input: 'neighbors',
      texts: dragonPair.map((s) => [s.previous, s.fragment, s.next].join('\n')),
    },
    { input: 'summary', texts: dragonPair.map((s) => [s.title, s.summary, s.fragment].join('\n')) },
  ];
  const passages = variants.flatMap((v) => v.texts);
  const logits = await predict(query, passages);
  if (!logits || logits.length !== passages.length || !logits.every(Number.isFinite))
    throw Error('固定片段对照未收到有效的重排分数');
  const [target, distractor] = dragonPair;
  return variants.map(({ input }, i) => {
    const a = logits[2 * i]!;
    const b = logits[2 * i + 1]!;
    return {
      query,
      input,
      logits: { [target.id]: a, [distractor.id]: b },
      winner: a === b ? 'tie' : a > b ? target.id : distractor.id,
    };
  });
}

export const weightCaps = [0.38, 0.45, 0.5, 0.55] as const;
interface FusionProbe {
  query: string;
  gold: string[];
  subqueries?: string[];
  event?: boolean;
}

export const fusionProbes: FusionProbe[] = [
  { query: 'セリカの葛藤', gold: ['37'] },
  { query: '骑士的去向', gold: ['65'] },
  { query: '皇帝宣判第三皇女有罪并剥夺她的皇籍', gold: ['108'] },
  { query: '拍卖会竞价', gold: ['66', '68'] },
  { query: '被指控有罪、放逐审判', gold: ['33'], event: true },
  { query: rescueQuery, gold: ['prologue'], event: true },
  {
    query: '主人公怎样想出了自爆的招式',
    gold: ['3'],
    subqueries: ['自爆の技を初めて習得した場面'],
  },
  { query: '女孩吐出藏起来的水晶球并交给同伴', gold: ['57', '58'], event: true },
];
