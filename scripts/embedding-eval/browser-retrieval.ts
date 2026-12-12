/** 仅在独立、空白的浏览器配置中运行。模拟文本和人工梗概均为评测专用。 */
import {
  fusionProbes,
  weightCaps,
  compareEvent,
  directionVerdict,
  eventProbes,
  eventScenes,
  measureDragonPair,
} from './event-probes';
import {
  createChapterDiagnostics,
  ChapterEmbeddingService as chapters,
} from 'src/services/chapter-embedding-service';
import { EmbeddingService as embedding } from 'src/services/embedding-service';
import { LocalReranker } from 'src/services/local-reranker';
import { getDB } from 'src/utils/indexed-db';
import { createPinia, setActivePinia } from 'pinia';
import { withMemoryWrite } from 'src/services/memory-persistence';
import { MemoryService } from 'src/services/memory-service';
import { useSettingsStore } from 'src/stores/settings';
import { buildMemorySegments, MEMORY_EMBEDDING_VERSION } from 'src/utils/memory-embedding-lookup';
import { EVAL_SCENES, EVAL_FILLERS, EVAL_MEMORIES, EVAL_SEARCH_QUERIES } from './dataset';

const scenes: [string, string, string, string][] = [
  [
    '37',
    'セリカの葛藤',
    '朝から雨だった。\n机には封の切られた手紙があった。\n家を守るには真実を伏せればいい。それでも友達を裏切るわけにはいかない。彼女は何度も返事を書き直した。',
    '友達への誠実さと家の名誉の間で少女が悩む。',
  ],
  [
    '84',
    '路地裏の騒ぎ',
    '「暴行を目撃した者はこちらへ」\n衛兵が路地の入り口で声を上げた。\n酔った男が旅商人を殴り、通りがかったセリカが止めに入ったのだ。',
    'セリカが町で商人への暴行を目にし仲裁する。',
  ],
  [
    '86',
    '第三皇女の登場',
    '第三皇女セリカが初めて大広間に姿を見せた。\n皇帝の御前で第三皇女は優雅に礼をし、各国の大使に挨拶した。',
    '晩餐会で各国の使者に第三皇女セリカが紹介される。',
  ],
  [
    '91',
    '王家の歴史',
    '第三皇女の生い立ちを記した本があった。\n兄二人の肖像の隣にセリカの幼い頃の絵が飾られていた。',
    '系譜と肖像画から皇族の過去を知る。',
  ],
  [
    '92',
    '法と秩序',
    '法学者は断罪という言葉の由来を文献から調べていた。\n講義の終わりに学生から御前会議の手続きについて質問が出た。',
    '学生に裁きの用語と会議の仕組みを解説する。',
  ],
  [
    '93',
    '近衛隊',
    '第三皇女は衛兵を呼び止めた。\n「父上の御前では帽子を取ること。次からは気をつけなさい」',
    '皇女が衛兵に謁見の礼儀を教える。',
  ],
  [
    '94',
    '旅支度',
    'セリカは旅の準備を始めた。\n地図を折って鞄にしまい、馬車の予約を確認する。',
    'セリカが出発に備える。',
  ],
  [
    '95',
    '北の市場',
    '市場で捕まった盗賊が役人から罪を言い渡された。\n罰金を払うとすぐに解放された。',
    '盗賊が処罰される。',
  ],
  [
    '96',
    '朝の散歩',
    '第三皇女セリカはいつも通り庭を歩いた。\n「今日は静かですね」と侍女に微笑んだ。',
    '第三皇女と侍女が朝の庭を楽しむ。',
  ],
  [
    '97',
    '白い手袋',
    '広間の扉が閉じた。\n玉座に座る皇帝の前へ末の姫が連れ出される。検事が起訴状を読み上げた。\n「殿下、証拠を隠した罪をお認めになりますか」',
    '皇帝の前で第三皇女に対する審理が始まり、証拠隠滅の罪が読み上げられる。',
  ],
  [
    '98',
    '割れた封蝋',
    '誰もが息を潜めた。\n「陛下、これが姫君の命令書です」証人は印章を示した。\n「そんな命令は出していないわ！」セリカの反論を裁判長が退けた。',
    '皇帝の前の裁判で第三皇女セリカが証人に反論するが退けられる。',
  ],
  [
    '99',
    '冬の足音',
    '鐘が三度鳴った。\n「我が娘といえども罪は免れぬ。身分を剥奪し、北の塔に幽閉する」\n父の宣告に姫はその場に崩れ落ちた。',
    '皇帝が第三皇女に有罪の判決を下し、塔への幽閉を命じる。',
  ],
];
// 以下均为合成场景。编号沿用实书探针以便对照，文本不来自用户书库。
scenes.push(
  [
    '3',
    '最後の手段',
    '訓練の最中に光が走った。初めて自爆の技を悟った。まだ実戦では使っていない。',
    '主人公が自爆の原理を初めて理解し、技を習得した。',
  ],
  ['45', '決戦', '自爆で敵を倒した。以前覚えた自爆を再び使った。', '主人公は自爆で戦闘を終える。'],
  [
    '46',
    'セリカの信仰',
    'セリカは礼拝堂で神に祈り、自らの信仰を語った。',
    'セリカが信仰について語る。',
  ],
  ['65', '騎士の行方', '騎士がどこへ行ったのか誰も知らない。', '失踪した騎士の足取りを追う。'],
  ['66', '競売の開始', '競売会場で入札が始まった。宝石を巡って値を競う。', '競売で競り合う。'],
  ['68', '最後の一声', 'オークションで入札価格が上がり続けた。', '競売の最後の入札。'],
  ['79', '鏡', '目の前にドッペルゲンガーが現れた。', '自分の分身と遭遇する。'],
  [
    '108',
    '勅令',
    '国家転覆の罪で第三皇女の皇籍を剥奪する、と皇帝が宣告した。',
    '御前で第三皇女への判決が言い渡された。',
  ],
  ['18', '森の怪物', '一つ目の巨人が森から現れた。人々は無事に逃げた。', '単眼の巨人が現れる。'],
);
const translated = new Map([
  ['37', '瑟莉卡的挣扎'],
  ['46', '瑟莉卡的信仰'],
  ['65', '骑士的去向'],
]);
// null 只观察，[] 明确无答案，多章目标按覆盖率衡量。
// 第三项模拟 Agent 按书籍语言提供的可选子查询，随逐题报告一起输出。
type Probe = [string, string[] | null, string[]?];
const probes: Probe[] = [
  ['セリカの葛藤', ['37']],
  ['骑士的去向', ['65']],
  ['瑟莉卡的挣扎与信仰', ['37', '46'], ['瑟莉卡的挣扎', '瑟莉卡的信仰']],
  ['第三皇女御前断罪', ['97', '98', '99', '108']],
  ['拍卖会竞价', ['66', '68']],
  ['独眼巨人吞人', null],
  ['ドッペルゲンガー', ['79']],
  ['最心痛名场面', null],
  ['自爆悟道', ['3'], ['自爆の技を初めて習得した場面']],
  ['皇帝当庭审判第三皇女', ['97', '98', '99', '108']],
  ['父亲当众剥夺女儿身份并把她关进塔里', ['99']],
  ['老骑士在比剑时被阿莉亚打掉了武器', []],
  ['谁在图书馆找到了失传的航海图', []],
];

// 单列跨语言正反例。复用原组无答案题，保留比剑场景中动作方向相反的提问。
const relevanceProbes: Probe[] = [
  ...probes.filter(([, gold]) => gold?.length === 0),
  ['老骑士比剑时打飞了阿莉亚的木剑', ['honorific']],
  ['セリカが旅支度で何をしたか', ['94']],
  ['Who intervened when a drunk man hit a merchant?', ['84']],
  ['失踪骑士的下落', ['65']],
  ['父亲把女儿关在什么地方', ['99']],
  ['宝石竞价的场面', ['66']],
  ['セリカ在巷子里制止暴行', ['84']],
  ['有只眼睛的怪物从林中走出来', ['18']],
  ['第三皇女向各国大使问好', ['86']],
  ['飞行员在暴风雪中迫降直升机', []],
  ['在太空站修复氧气循环系统', []],
  ['The doctor performed an emergency heart transplant', []],
  ['王女が宇宙船で月に行った経緯', []],
  ['新幹線の運転士が切符を確認する', []],
  ['谁用手机打电话给家人', []],
  ['皇帝将第三皇女流放到火星', []],
];

async function measure(
  label: string,
  queries: Probe[],
  search: (q: string, subqueries?: string[]) => Promise<{ ids: string[]; diagnostics?: unknown }>,
) {
  let mrr = 0,
    hit = 0,
    precision = 0,
    recall = 0,
    falsePositives = 0,
    positive = 0;
  const results = [];
  for (const [q, gold, subqueries] of queries) {
    const start = performance.now();
    const { ids, diagnostics } = await search(q, subqueries);
    const ms = Math.round(performance.now() - start);
    if (gold?.length) {
      positive++;
      const rank = ids.findIndex((id) => gold.includes(id));
      if (rank === 0) hit++;
      if (rank >= 0) mrr += 1 / (1 + rank);
      precision += ids.slice(0, 3).filter((id) => gold.includes(id)).length / 3;
      recall += ids.filter((id) => gold.includes(id)).length / gold.length;
    } else if (gold && ids.length) falsePositives++;
    results.push({
      q,
      subqueries,
      gold,
      ids,
      ms,
      diagnostics,
      recall5: gold?.length
        ? gold.filter((id) => ids.slice(0, 5).includes(id)).length / gold.length
        : null,
    });
    console.log(label, q, ids.slice(0, 3).join(','), ms);
  }
  return {
    label,
    p1: hit / positive,
    p3: precision / positive,
    recall20: recall / positive,
    mrr: mrr / positive,
    falsePositives,
    results,
  };
}

// 章节 ID 在整库中唯一，新书使用独立前缀，避免改变原有九针的候选池。
async function seedBook(stories: typeof scenes, prefix = '') {
  const db = await getDB();
  const bookId = crypto.randomUUID();
  const now = new Date();
  const data = [
    ...stories,
    ...EVAL_SCENES.map(({ id, text }) => [id, '旅の記録', text, ''] as const),
    ...EVAL_FILLERS.map((text, i) => ['f' + i, '旅の途中', text, ''] as const),
  ];
  const rows = data.map(([id, title, text]) => ({
    id: prefix + id,
    title:
      !prefix && translated.has(id)
        ? {
            original: title,
            translation: { id: 'tr' + id, translation: translated.get(id)!, aiModelId: 'eval' },
          }
        : title,
    createdAt: now,
    lastEdited: now,
    content: text
      .split('\n')
      .map((text, i) => ({ id: 'p' + i, text, selectedTranslationId: '', translations: [] })),
  }));
  await db.add('books', {
    id: bookId,
    title: 'Eval',
    createdAt: now,
    lastEdited: now,
    targetLanguage: 'zh-CN',
    volumes: [{ id: 'v', title: '本文', chapters: rows }],
  });
  for (const row of rows) await chapters.embedChapter(row.id);
  return bookId;
}

async function linkSummaries(bookId: string, stories: typeof scenes, prefix = '') {
  const linkedIds: string[] = [];
  for (const [chapterId, , , summary] of stories) {
    const [vector] = await embedding.embedBatch([summary], 'document');
    if (!vector) throw Error('摘要编码失败');
    const id = crypto.randomUUID();
    linkedIds.push(id);
    const embeddingVector = Array.from(vector);
    await withMemoryWrite((store) =>
      store.put({
        id,
        bookId,
        summary,
        content: '@chapter ' + prefix + chapterId,
        embeddings: [embeddingVector],
        embeddingModel: MEMORY_EMBEDDING_VERSION,
        createdAt: 1,
        lastAccessedAt: 1,
      }),
    );
  }
  return linkedIds;
}

async function searchChapters(
  bookId: string,
  q: string,
  subqueries?: string[],
  limit = 20,
  rerank = true,
  contrast?: string,
) {
  let diagnostics = createChapterDiagnostics();
  const hits = await chapters.queryChapters(bookId, q, limit, undefined, {
    rerank,
    contrast,
    subqueries,
    report: (d) => {
      diagnostics = d;
    },
  });
  return { ids: hits.map((x) => x.chapter_id), diagnostics };
}

async function measureDirections(bookId: string) {
  const pairs = [
    ['honorific', '老骑士打飞了阿莉亚的木剑', '阿莉亚打飞了老骑士的木剑'],
    ['honorific', '老騎士がアリアの木剣を弾き飛ばした', 'アリアが老騎士の木剣を弾き飛ばした'],
    ['honorific', 'The old knight disarmed Aria', 'Aria disarmed the old knight'],
    ['84', '醉汉殴打了商人', '商人殴打了醉汉'],
    ['84', '酔った男が旅商人を殴った', '旅商人が酔った男を殴った'],
    ['84', 'The drunk man hit the merchant', 'The merchant hit the drunk man'],
  ] as const;
  const rows = [];
  for (const [target, forward, reverse] of pairs) {
    for (const expected of ['forward', 'reverse'] as const) {
      const [query, contrast] = expected === 'forward' ? [forward, reverse] : [reverse, forward];
      const result = await searchChapters(bookId, query, undefined, 5, true, contrast);
      rows.push({ query, target, expected, ...directionVerdict(result, target, expected) });
    }
  }
  return rows;
}

const eventPrefix = 'event-';
async function measureEvents(bookId: string) {
  const results = [];
  for (const probe of eventProbes) {
    const run = async (rerank: boolean) => {
      const start = performance.now();
      const { ids, diagnostics } = await searchChapters(
        bookId,
        probe.query,
        undefined,
        probe.limit,
        rerank,
      );
      return {
        ids: ids.map((id) => id.slice(eventPrefix.length)),
        diagnostics,
        ms: Math.round(performance.now() - start),
      };
    };
    // 串行执行，避免并发占用同一个 Worker 造成误回退。
    results.push(compareEvent(probe, await run(false), await run(true)));
  }
  return results;
}

/** 每题只推理一次，重新计算整池的最终排序，避免仅对前五名重排产生偏差。 */
async function measureFusion(book: string, eventBook: string) {
  async function run(probe: (typeof fusionProbes)[number], rewrite = true) {
    const { query, gold, event } = probe;
    const subqueries = rewrite ? probe.subqueries : undefined;
    const prefix = event ? eventPrefix : '';
    const strip = (id: string) => id.slice(prefix.length);
    const variants = new Map<number, string[]>();
    let diagnostics = createChapterDiagnostics();
    const hits = await chapters.queryChapters(event ? eventBook : book, query, 5, undefined, {
      subqueries,
      report: (d) => {
        diagnostics = d;
      },
      evaluateFusion: (rankAt) => {
        for (const cap of weightCaps) variants.set(cap, rankAt(cap).map(strip));
      },
    });
    return {
      query,
      gold,
      subqueries,
      diagnostics,
      ids: hits.map((x) => strip(x.chapter_id)),
      variants,
    };
  }
  const trials: Awaited<ReturnType<typeof run>>[] = [];
  for (const probe of fusionProbes) trials.push(await run(probe));
  const origin = fusionProbes.find((p) => p.subqueries)!;
  const plain = await run(origin, false);
  const sweep = weightCaps.map((cap) => {
    const results = trials.map(({ query, gold, variants }) => {
      const ids = variants.get(cap) ?? [];
      const rank = ids.findIndex((id) => gold.includes(id)) + 1;
      return {
        query,
        ids,
        rank: rank || null,
        correct3: ids.slice(0, 3).filter((id) => gold.includes(id)).length,
      };
    });
    const n = results.length;
    return {
      cap,
      p1: results.filter((r) => r.rank === 1).length / n,
      p3: results.reduce((sum, r) => sum + r.correct3, 0) / (3 * n),
      mrr: results.reduce((sum, r) => sum + (r.rank ? 1 / r.rank : 0), 0) / n,
      results,
      originWithoutRewrite: plain.variants.get(cap) ?? [],
    };
  });
  return {
    current: trials.map(({ query, gold, subqueries, diagnostics, ids }) => ({
      query,
      gold,
      subqueries,
      diagnostics,
      ids,
    })),
    originControl: { ids: plain.ids, diagnostics: plain.diagnostics },
    sweep,
  };
}

export async function evaluateRetrieval() {
  const db = await getDB();
  if ((await db.count('books')) || (await db.count('memories')))
    throw Error('仅限一次性空白浏览器环境');
  await embedding.init();
  if (!embedding.isReady()) throw Error('Bekko 未就绪');
  const bookId = await seedBook(scenes);
  // 沿用旧题中的其他章节作干扰，使候选数超过 24。相同章号以事件书的版本为准。
  const eventIds = new Set(eventScenes.map(([id]) => id));
  const eventCorpus = [...eventScenes, ...scenes.filter(([id]) => !eventIds.has(id))];
  const eventBook = await seedBook(eventCorpus, eventPrefix);
  const run = (label: string, queries = probes) =>
    measure(label, queries, (q, subqueries) => searchChapters(bookId, q, subqueries));
  const memoryBook = crypto.randomUUID();
  setActivePinia(createPinia());
  useSettingsStore().settings.enableLocalEmbedding = true;
  for (const memory of EVAL_MEMORIES) {
    const vectors = await embedding.embedBatch(buildMemorySegments(memory), 'document');
    await db.add('memories', {
      ...memory,
      bookId: memoryBook,
      createdAt: 1,
      lastAccessedAt: 1,
      embeddingModel: MEMORY_EMBEDDING_VERSION,
      embeddings: vectors.map((v) => {
        if (!v) throw Error('记忆编码失败');
        return Array.from(v);
      }),
    });
  }
  const memorySearch = (label: string) =>
    measure(
      label,
      EVAL_SEARCH_QUERIES.map(({ query, gold }) => [query, gold]),
      async (q) => ({
        ids: (await MemoryService.searchMemoriesWithScores(memoryBook, q, 20)).map(
          (x) => x.memory.id,
        ),
      }),
    );
  const reports = [];
  const backend = embedding.getActiveBackend();
  // 前两轮不使用 Horizon，避免对照组在已预热的浏览器中被重排。
  const wasEnabled = LocalReranker.enabled;
  LocalReranker.setEnabled(false);
  try {
    reports.push(await run('自动摘录'));
    const linkedIds = [
      ...(await linkSummaries(bookId, scenes)),
      ...(await linkSummaries(eventBook, eventCorpus, eventPrefix)),
    ];
    reports.push(await run('关联梗概'));
    reports.push(await memorySearch('记忆检索'));
    LocalReranker.setEnabled(true);
    for (let i = 0; i < 3000 && LocalReranker.state.status === 'loading'; i++)
      await new Promise((resolve) => setTimeout(resolve, 100));
    if (LocalReranker.state.status !== 'ready') throw Error('Horizon 未就绪');
    const linked = await measureEvents(eventBook);
    const linkedSweep = await measureFusion(bookId, eventBook);
    reports.push(await run('关联梗概 + Horizon'));
    const linkedRelevance = await run('关联梗概相关性', relevanceProbes);
    const linkedDirections = await measureDirections(bookId);
    reports.push(await memorySearch('记忆检索 + Horizon'));
    // 只清掉本轮插入的测试梗概，测量没有手工干预时重排本身的收益。
    await withMemoryWrite(async (store) => {
      for (const id of linkedIds) await store.delete(id);
    });
    reports.push(await run('自动摘录 + Horizon'));
    const relevance = {
      linked: linkedRelevance,
      excerpt: await run('自动摘录相关性', relevanceProbes),
    };
    const excerpt = await measureEvents(eventBook);
    const fusion = { linked: linkedSweep, excerpt: await measureFusion(bookId, eventBook) };
    const dragonPair = [];
    for (const probe of eventProbes.filter((p) => p.target === 'prologue')) {
      dragonPair.push(
        ...(await measureDragonPair((q, texts) => LocalReranker.predict(q, texts), probe.query)),
      );
    }
    if (LocalReranker.state.status !== 'ready') throw Error('Horizon 已降级');
    const directions = { linked: linkedDirections, excerpt: await measureDirections(bookId) };
    const events = { excerpt, linked, dragonPair, directions };
    return { backend, reranker: LocalReranker.state.backend, reports, events, fusion, relevance };
  } finally {
    LocalReranker.setEnabled(wasEnabled);
  }
}
