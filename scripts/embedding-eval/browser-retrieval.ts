/** 仅在独立、空白的浏览器配置中运行。模拟文本和人工梗概均为评测专用。 */
import { ChapterEmbeddingService as chapters } from 'src/services/chapter-embedding-service';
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
const probes: [string, string[]][] = [
  ['セリカの葛藤', ['37']],
  ['第三皇女御前断罪', ['97', '98', '99']],
  ['皇帝当庭审判第三皇女', ['97', '98', '99']],
  ['父亲当众剥夺女儿身份并把她关进塔里', ['99']],
  ['老骑士在比剑时被阿莉亚打掉了武器', []],
  ['谁在图书馆找到了失传的航海图', []],
];

async function measure(
  label: string,
  queries: [string, string[]][],
  search: (q: string) => Promise<string[]>,
) {
  let mrr = 0,
    hit = 0,
    precision = 0,
    recall = 0,
    falsePositives = 0,
    positive = 0;
  const results = [];
  for (const [q, gold] of queries) {
    const start = performance.now();
    const ids = await search(q);
    const ms = Math.round(performance.now() - start);
    if (gold.length) {
      positive++;
      const rank = ids.findIndex((id) => gold.includes(id));
      if (rank === 0) hit++;
      if (rank >= 0) mrr += 1 / (1 + rank);
      precision += ids.slice(0, 3).filter((id) => gold.includes(id)).length / 3;
      recall += ids.filter((id) => gold.includes(id)).length / gold.length;
    } else if (ids.length) falsePositives++;
    results.push({ q, gold, ids, ms });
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

export async function evaluateRetrieval() {
  const db = await getDB();
  if ((await db.count('books')) || (await db.count('memories')))
    throw Error('仅限一次性空白浏览器环境');
  const bookId = crypto.randomUUID();
  const now = new Date();
  const data = [
    ...scenes,
    ...EVAL_SCENES.map(({ id, text }) => [id, '旅の記録', text, ''] as const),
    ...EVAL_FILLERS.map((text, i) => ['f' + i, '旅の途中', text, ''] as const),
  ];
  const rows = data.map(([id, title, text]) => ({
    id,
    title,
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
  await embedding.init();
  if (!embedding.isReady()) throw Error('Bekko 未就绪');
  for (const row of rows) await chapters.embedChapter(row.id);
  const run = (label: string) =>
    measure(label, probes, async (q) =>
      (await chapters.queryChapters(bookId, q, 20)).map((x) => x.chapter_id),
    );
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
      async (q) =>
        (await MemoryService.searchMemoriesWithScores(memoryBook, q, 20)).map((x) => x.memory.id),
    );
  const reports = [];
  const backend = embedding.getActiveBackend();
  // 前两轮不使用 Horizon，避免对照组在已预热的浏览器中被重排。
  const wasEnabled = LocalReranker.enabled;
  LocalReranker.setEnabled(false);
  try {
    reports.push(await run('自动摘录'));
    const linkedIds: string[] = [];
    for (const [chapterId, , , summary] of scenes) {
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
          content: '@chapter ' + chapterId,
          embeddings: [embeddingVector],
          embeddingModel: MEMORY_EMBEDDING_VERSION,
          createdAt: 1,
          lastAccessedAt: 1,
        }),
      );
    }
    reports.push(await run('关联梗概'));
    reports.push(await memorySearch('记忆检索'));
    LocalReranker.setEnabled(true);
    for (let i = 0; i < 3000 && LocalReranker.state.status === 'loading'; i++)
      await new Promise((resolve) => setTimeout(resolve, 100));
    if (LocalReranker.state.status !== 'ready') throw Error('Horizon 未就绪');
    reports.push(await run('关联梗概 + Horizon'));
    reports.push(await memorySearch('记忆检索 + Horizon'));
    // 只清掉本轮插入的测试梗概，测量没有手工干预时重排本身的收益。
    await withMemoryWrite(async (store) => {
      for (const id of linkedIds) await store.delete(id);
    });
    reports.push(await run('自动摘录 + Horizon'));
    if (LocalReranker.state.status !== 'ready') throw Error('Horizon 已降级');
    return { backend, reranker: LocalReranker.state.backend, reports };
  } finally {
    LocalReranker.setEnabled(wasEnabled);
  }
}
