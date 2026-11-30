/**
 * 记忆召回评测集：一本虚构的异世界网文（原文日文、记忆用简中书写）。
 *
 * 记忆分两类，对应两种召回方式：
 * - 翻译约定（m-*）：原文写法往往只写在正文里（「ヴァシリ殿 → 瓦西里阁下」），
 *   与大段剧情原文的语义相似度很低，要靠原文里出现这个写法来触发。
 * - 剧情与设定（p-*）：用译名写成，要靠语义或角色、术语命中来召回。
 *
 * 每个场景标注翻译它时需要的记忆（gold）和带出来也不算错的记忆（optional）。
 * 文本都是为评测写的，不取自任何作品。
 */

export interface EvalMemory {
  id: string;
  summary: string;
  content: string;
}

export interface EvalScene {
  id: string;
  text: string;
  gold: string[];
  optional?: string[];
}

export interface EvalEntity {
  name: string;
  translation: string;
}

export const EVAL_CHARACTERS: EvalEntity[] = [
  { name: 'レイン', translation: '雷因' },
  { name: 'アリア', translation: '阿莉亚' },
  { name: 'ヴァシリ', translation: '瓦西里' },
  { name: 'ミーナ', translation: '米娜' },
  { name: 'ガルド', translation: '加尔德' },
  { name: 'セリス', translation: '赛莉丝' },
];

export const EVAL_TERMS: EvalEntity[] = [
  { name: '冒険者ギルド', translation: '冒险者公会' },
  { name: '分身の術', translation: '分身术' },
  { name: '銀の盾', translation: '银之盾' },
  { name: '魔石', translation: '魔石' },
  { name: '王都', translation: '王都' },
];

export const EVAL_MEMORIES: EvalMemory[] = [
  // ── 翻译约定：原文写法只在正文里 ──
  {
    id: 'm-honorific',
    summary: '敬称与称呼的翻译约定',
    content:
      'ヴァシリ殿 → 瓦西里阁下；アリア様 → 阿莉亚大人。「〜さん」同辈之间省略，对年长者译作先生或小姐。',
  },
  {
    id: 'm-ranks',
    summary: '冒险者等级体系与识别牌',
    content:
      '冒险者共六个等级，由低到高：ホワイト（纯白级）、アイアン（铁级）、ブロンズ（青铜级）、シルバー（白银级）、ゴールド（黄金级）、プラチナ（白金级）。原文的「〜ランク」「〜クラス」一律译作「级」。識別票 译作「识别牌」，依頼 译作「委托」。',
  },
  {
    id: 'm-pov',
    summary: '视角切换标记的格式',
    content: '《別視点》→《另一视角》；《○○視点》→《○○视角》。保留书名号，单独成段。',
  },
  {
    id: 'm-skillformat',
    summary: '技能与魔法名的格式',
    content:
      '技能名、魔法名保留【】，按意思翻译，不音译：【ホーリーランス】→【圣光枪】，【鑑定】→【鉴定】。',
  },
  {
    id: 'm-sfx',
    summary: '拟声词的处理方式',
    content: 'ゴゴゴ → 轰隆隆；ドカーン → 轰——。保留原文的停顿，不要改写成叙述句。',
  },
  {
    id: 'm-monster',
    summary: '魔物名称译法',
    content:
      'ゴブリン → 哥布林；ホブゴブリン → 大哥布林；ゴブリンシャーマン → 哥布林萨满；オーク → 兽人；スライム → 史莱姆。',
  },
  {
    id: 'm-money',
    summary: '货币单位与换算',
    content: '銅貨、銀貨、金貨 分别译作铜币、银币、金币。1 金币 = 100 银币 = 10000 铜币。',
  },
  {
    id: 'm-first-person',
    summary: '雷因的第一人称与内心独白',
    content: 'レイン自称「俺」，译作「我」。内心吐槽用短句，句尾不加「呢」「啊」之类的语气词。',
  },
  // ── 翻译约定：原文写法在摘要里 ──
  {
    id: 'm-bride',
    summary: 'お嫁さん 统一译作「媳妇」',
    content: '旅店老板娘打趣时的用词，不译作新娘。',
  },
  // ── 全书通用的标点约定 ──
  {
    id: 'm-punctuation',
    summary: '省略号与破折号写法',
    content: '「……」统一用六个点；「――」译作「——」。',
  },
  // ── 与评测场景无关的约定 ──
  { id: 'm-train', summary: '魔導列車 译作「魔导列车」', content: '不译作魔法火车。' },
  {
    id: 'm-church',
    summary: '教会职阶译名',
    content: '司祭 → 司祭；枢機卿 → 枢机主教；聖女 → 圣女；大聖堂 → 大圣堂。',
  },
  {
    id: 'm-dragon',
    summary: '龙族的称呼',
    content: 'ドラゴン → 龙；ワイバーン → 飞龙；竜人 → 龙人。',
  },
  {
    id: 'm-school',
    summary: '学院的年级与班级',
    content: '一年生 → 一年级生；Aクラス → A班。学院的クラス译作「班」，与冒险者等级无关。',
  },
  // ── 剧情与设定 ──
  {
    id: 'p-registration',
    summary: '雷因在公会登记成为冒险者',
    content: '雷因在王都的冒险者公会登记，由前台米娜办理手续，从最低等级开始接委托。',
  },
  {
    id: 'p-mina',
    summary: '米娜对雷因的怀疑',
    content: '米娜发现雷因报告的讨伐数远超单人能完成的量，开始暗中留意他，但没有上报。',
  },
  {
    id: 'p-clone',
    summary: '分身术的代价与记忆回流',
    content:
      '雷因每放出一个分身就分走一半魔力；分身死亡时，死前的记忆和痛觉会回流到本体。让分身自爆是他的常用战术。',
  },
  {
    id: 'p-aria',
    summary: '阿莉亚的身世',
    content: '阿莉亚是前王国骑士团副团长的女儿。父亲因叛国罪被处死，她隐瞒身份成为冒险者。',
  },
  {
    id: 'p-vasili',
    summary: '瓦西里的身份与口吻',
    content:
      '瓦西里是退役的老骑士，曾与阿莉亚的父亲共事。说话老派，自称「老夫」，对后辈用命令口气。',
  },
  {
    id: 'p-shield',
    summary: '银之盾小队的成员',
    content:
      '小队「银之盾」共五人：队长兼盾卫加尔德、治疗师赛莉丝等。加尔德与赛莉丝是青梅竹马，战斗中经常拌嘴。',
  },
  {
    id: 'p-inn',
    summary: '雷因与阿莉亚同住一家旅店',
    content: '两人为了省钱住在同一家旅店的相邻房间，老板娘一直误会他们是一对。',
  },
  {
    id: 'p-sewer',
    summary: '王都地下水道失踪案',
    content: '近一个月有多名搬运工在地下水道失踪。雷因和阿莉亚接下调查委托，在壁面发现了爪痕。',
  },
  {
    id: 'p-stone',
    summary: '魔石收购与公会抽成',
    content: '公会收购魔石时抽取两成手续费，包含解体与鉴定。中型魔石约值四十银币。',
  },
  {
    id: 'p-ruins',
    summary: '古代遗迹的封印',
    content: '遗迹最深处的门上有七道纹章封印，全部熄灭后守护者石像会苏醒。',
  },
  {
    id: 'p-hometown',
    summary: '雷因的故乡与黑铠骑士',
    content:
      '雷因幼年时村子被烧毁，凶手是胸前有展翼之鹰纹章的黑铠骑士。他成为冒险者就是为了找到这个人。',
  },
  {
    id: 'p-dream',
    summary: '雷因反复做的噩梦',
    content: '雷因经常梦见故乡燃烧的那一夜，醒来时总是握紧拳头。',
  },
  {
    id: 'p-mana',
    summary: '雷因的魔力总量异常',
    content: '雷因的魔力量是常人的十倍以上，这是他能同时维持多个分身的原因。',
  },
  // ── 与评测场景无关的剧情 ──
  {
    id: 'p-tournament',
    summary: '王都武斗大会的规则',
    content: '每年秋天举办，分个人赛与团体赛，禁止使用致死魔法，冠军可以觐见国王。',
  },
  {
    id: 'p-princess',
    summary: '第三公主的秘密委托',
    content: '第三公主托人寻找失窃的王家印章，要求不得惊动近卫骑士团。',
  },
  {
    id: 'p-elf',
    summary: '精灵村落的结界',
    content: '北方森林的精灵村落被迷雾结界包围，没有向导的人会一直绕回入口。',
  },
  {
    id: 'p-ship',
    summary: '港口城市的走私船',
    content: '港口的商会暗中用渔船走私违禁药草，船底有夹层。',
  },
  {
    id: 'p-curse',
    summary: '赛莉丝家族的诅咒',
    content: '赛莉丝的家族代代有人在二十岁前失去声音，她学治疗魔法是为了解开诅咒。',
  },
  {
    id: 'p-sword',
    summary: '阿莉亚佩剑的来历',
    content: '阿莉亚的细剑是母亲的遗物，剑柄里藏着一枚家徽。',
  },
  {
    id: 'p-letter',
    summary: '瓦西里收到的匿名信',
    content: '瓦西里收到一封没有署名的信，信里警告他不要再追查十年前的旧案。',
  },
  {
    id: 'p-festival',
    summary: '收获祭的习俗',
    content: '收获祭当晚，镇上的人会把写着愿望的纸灯放进河里。',
  },
  {
    id: 'p-swamp',
    summary: '毒沼地带的生态',
    content: '南方毒沼的雾气会腐蚀金属，当地猎人只用骨制武器。',
  },
];

export const EVAL_SCENES: EvalScene[] = [
  {
    id: 'ranks',
    text: `冒険者ギルドの受付で、レインは一枚の識別票を受け取った。真っ白な金属板に、自分の名前だけが刻まれている。
「登録は完了です。最初は皆さんホワイトクラスからの出発になります」
ミーナは慣れた手つきで書類をまとめながら説明を続けた。依頼を十件こなせばアイアンへの昇格試験を受けられること、失敗が続けば降格もありうること。
「シルバーランク以上になると、指名の依頼も入るようになりますよ」
「先は長そうだな」
レインは識別票を首から下げ、掲示板に並ぶ依頼書へ目を向けた。薬草の採取、下水道の掃除、迷い猫の捜索。どれも銅貨数枚の仕事ばかりだった。`,
    gold: ['m-ranks', 'm-money', 'p-registration'],
    optional: ['m-school', 'p-mina'],
  },
  {
    id: 'honorific',
    text: `訓練場の隅で、アリアは木剣を構えたまま動かなかった。
「ヴァシリ殿、もう一本お願いします」
「よかろう。だが今度は足を止めるな」
老騎士は片手で剣を持ち、ゆっくりと間合いを詰めていく。打ち合う音が三度響き、四度目でアリアの木剣が宙を舞った。
「踏み込みが浅い。お前の父上も同じ癖を持っておった」
アリアは唇を噛み、落ちた木剣を拾い上げた。父の話が出るたびに、胸の奥が冷たくなる。`,
    gold: ['m-honorific', 'p-aria', 'p-vasili'],
    optional: ['p-sword', 'p-letter'],
  },
  {
    id: 'pov',
    text: `《別視点》
あの新人が登録に来てから、もう一月になる。
ミーナは帳簿をめくりながら、小さくため息をついた。依頼の達成数は申し分ない。けれど、報告書に書かれた討伐数がどう考えても一人分ではないのだ。
「ミーナさん、また難しい顔してますね」
同僚に声をかけられ、彼女は慌てて帳簿を閉じた。
「なんでもありません。少し計算が合わなくて」
本当は、合わないのは計算ではなかった。`,
    gold: ['m-pov', 'p-mina'],
    optional: ['m-honorific', 'p-registration', 'm-ranks'],
  },
  {
    id: 'clone',
    text: `分身の俺が三体、洞窟の奥へ走っていく。
残された本体の俺は、岩陰に身を潜めて魔力の残量を確かめた。分身を一体出すたびに、魔力は半分ずつ持っていかれる。三体も出せば、ほとんど空だ。
遠くで爆音が響いた。少し遅れて、焼けるような痛みと一緒に記憶が流れ込んでくる。
――オークが五体。うち二体は自爆に巻き込んだ。
「割に合わないな、まったく」
俺は頭を振って、流れ込んできた死の感覚を追い払った。`,
    gold: ['p-clone', 'm-first-person', 'm-monster'],
    optional: ['p-mana', 'm-punctuation'],
  },
  {
    id: 'shield',
    text: `「前に出すぎるな、セリス！」
ガルドの怒鳴り声が森に響いた。大盾がホブゴブリンの棍棒を受け止め、鈍い音を立てる。
「わかってる！\u3000でもゴブリンシャーマンを先に潰さないと！」
セリスの杖の先に光が集まり、【ホーリーランス】の輝きが木々の間を貫いた。杖を持った小柄な影が吹き飛ぶ。
「一体仕留めた。残りは任せたわよ」
「まったく、うちの治癒師は血の気が多い」
銀の盾の五人は、いつも通りの連携で群れを押し返していった。`,
    gold: ['m-monster', 'm-skillformat', 'p-shield'],
    optional: ['p-curse'],
  },
  {
    id: 'bride',
    text: `「で、お嫁さんはいつ来るんだい？」
宿屋の女将がにやにやしながら皿を置いた。
「だから違うって言ってるだろ。アリアはただの仲間だ」
「へえ、毎晩一緒に帰ってくるのにねえ」
レインはスープを飲むふりをして顔を隠した。向かいの席で、当のアリアは何も聞こえていない顔でパンをちぎっている。`,
    gold: ['m-bride', 'p-inn'],
    optional: ['p-aria', 'p-sword'],
  },
  {
    id: 'sewer',
    text: `王都の地下水道は、思っていたよりずっと広かった。
松明の明かりが届く範囲には、苔むした石壁と濁った水しか見えない。レインは壁に残された引っかき傷に指を這わせた。
「三日前に消えた荷運びの男も、ここを通ったはずだ」
「足跡が途中で消えてる。持ち上げられたか、水に落ちたか」
アリアが屈み込んで水面を覗く。その瞬間、奥の暗がりで何かが水を掻く音がした。`,
    gold: ['p-sewer'],
    optional: ['p-aria', 'p-sword', 'p-inn'],
  },
  {
    id: 'stone',
    text: `「この大きさの魔石なら、銀貨で四十枚といったところですね」
ミーナは秤から魔石を下ろし、帳簿に数字を書き込んだ。
「ギルドの手数料が二割ですから、お渡しできるのは三十二枚になります」
「二割も取るのか」
「そのぶん、解体と鑑定はこちらで済ませていますから」
レインは渋い顔で銀貨の袋を受け取った。金貨一枚にはまだ遠い。`,
    gold: ['m-money', 'p-stone'],
    optional: ['p-mina', 'p-registration', 'm-skillformat'],
  },
  {
    id: 'ruins',
    text: `ゴゴゴ、と足元の石畳が震えた。
遺跡の最奥、封印の扉に刻まれた紋様が一つずつ光を失っていく。
「まずい、守護者が目を覚ます」
ヴァシリが剣の柄に手をかけた。扉の向こうから、岩と岩がこすれ合うような唸りが聞こえてくる。
ドカーン、と轟音が響き、扉が内側から弾け飛んだ。`,
    gold: ['m-sfx', 'p-ruins'],
    optional: ['p-vasili', 'p-letter'],
  },
  {
    id: 'hometown',
    text: `夢の中で、村はまだ燃えていた。
赤い空の下を、幼いレインは裸足で走っている。母の声が後ろから聞こえた気がして振り返ると、そこには黒い鎧の騎士が立っていた。
胸の紋章だけが、炎に照らされてはっきりと見える。翼を広げた鷲。
目を覚ますと、宿の天井があった。握りしめた拳の中で、爪が掌に食い込んでいた。`,
    gold: ['p-hometown', 'p-dream'],
    optional: ['p-inn'],
  },
];

/** 不需要任何记忆的过场：用来把场景稀释成接近真实翻译块的长度，也用来检查误召回 */
export const EVAL_FILLERS: string[] = [
  `街道は朝から霧に包まれていた。荷馬車の車輪が泥を跳ね上げ、御者台の老人が何度目かのあくびをする。道の両側には刈り入れの終わった畑が広がり、ところどころに積まれた藁の山が、霧の中でぼんやりと丸い影を作っていた。
「昼までには晴れるさ」
老人は誰に言うでもなくつぶやき、手綱を軽く揺らした。馬は返事の代わりに鼻を鳴らし、変わらない歩調で進み続ける。荷台では、麻袋にもたれた旅人たちがそれぞれの姿勢で眠っていた。`,
  `市場は昼前がいちばん賑やかだ。干した魚の匂いと焼きたてのパンの匂いが混ざり合い、呼び込みの声があちこちから飛んでくる。
「そこの兄さん、林檎はどうだい。今朝もいだばかりだよ」
「三つもらおう」
果物屋の女は手早く林檎を布で拭き、紙袋に放り込んだ。隣の屋台では、子どもが飴細工の鳥をじっと見つめている。職人が細い棒を回すたび、透明な羽が少しずつ形になっていった。`,
  `雨は夜になっても止まなかった。窓を叩く音を聞きながら、暖炉の前で濡れた外套を広げる。薪がはぜるたびに、壁に映った影が大きく揺れた。
「明日も降るようなら、出発は延ばすしかないな」
「急ぐ旅でもないでしょう」
湯気の立つ茶碗が差し出された。受け取ると、指先にじんわりと熱が戻ってくる。屋根裏から、雨漏りを受ける桶の音が一定の間隔で聞こえていた。`,
];

export interface EvalChunk {
  id: string;
  text: string;
  gold: string[];
  optional: string[];
}

const scene = (id: string): EvalScene => {
  const found = EVAL_SCENES.find((item) => item.id === id);
  if (!found) throw new Error(`unknown scene ${id}`);
  return found;
};

function combine(id: string, sceneIds: string[], fillers: number[] = []): EvalChunk {
  const scenes = sceneIds.map(scene);
  const gold = [...new Set(scenes.flatMap((item) => item.gold))];
  const optional = [...new Set(scenes.flatMap((item) => item.optional ?? []))].filter(
    (memoryId) => !gold.includes(memoryId),
  );
  // 过场夹在场景之间，让需要的写法出现在长文中部
  const parts: string[] = [];
  const queue = fillers.map((index) => EVAL_FILLERS[index]!);
  if (queue.length > 0) parts.push(queue.shift()!);
  for (const item of scenes) {
    parts.push(item.text);
    if (queue.length > 0) parts.push(queue.shift()!);
  }
  return { id, text: parts.join('\n'), gold, optional };
}

/** 评测用的翻译块：单个场景、被过场稀释的场景、两个场景相连，以及没有任何相关记忆的块 */
export const EVAL_CHUNKS: EvalChunk[] = [
  ...EVAL_SCENES.map((item) => combine(`solo:${item.id}`, [item.id])),
  ...EVAL_SCENES.map((item) => combine(`diluted:${item.id}`, [item.id], [0, 1, 2])),
  combine('pair:honorific+sewer', ['honorific', 'sewer'], [0]),
  combine('pair:pov+stone', ['pov', 'stone'], [1]),
  combine('pair:clone+shield', ['clone', 'shield'], [2]),
  combine('pair:bride+hometown', ['bride', 'hometown'], [0]),
  combine('pair:ruins+ranks', ['ruins', 'ranks'], [1]),
  { id: 'none:fillers', text: EVAL_FILLERS.join('\n'), gold: [], optional: [] },
  { id: 'none:filler-0', text: EVAL_FILLERS[0]!, gold: [], optional: [] },
];

export interface EvalSearchQuery {
  query: string;
  gold: string[];
  optional?: string[];
}

/** search_memories 的评测查询：自然语言提问与直接搜原文写法 */
export const EVAL_SEARCH_QUERIES: EvalSearchQuery[] = [
  { query: '冒险者等级怎么翻译', gold: ['m-ranks'], optional: ['p-registration', 'm-school'] },
  { query: 'シルバーランク', gold: ['m-ranks'] },
  { query: 'ヴァシリ殿', gold: ['m-honorific'], optional: ['p-vasili', 'p-letter'] },
  { query: '视角切换的标记怎么写', gold: ['m-pov'] },
  { query: '《別視点》', gold: ['m-pov'] },
  { query: '分身死了会怎么样', gold: ['p-clone'], optional: ['p-mana'] },
  { query: '阿莉亚的父亲是谁', gold: ['p-aria'], optional: ['p-vasili', 'p-sword'] },
  { query: '银之盾有哪些成员', gold: ['p-shield'], optional: ['p-curse'] },
  { query: '魔石能卖多少钱', gold: ['p-stone'], optional: ['m-money'] },
  { query: '雷因为什么要当冒险者', gold: ['p-hometown'], optional: ['p-registration', 'p-dream'] },
  { query: '拟声词怎么处理', gold: ['m-sfx'] },
  { query: 'ゴブリンシャーマン', gold: ['m-monster'] },
  { query: '老板娘为什么误会他们', gold: ['p-inn'], optional: ['m-bride'] },
  { query: '地下水道找到了什么线索', gold: ['p-sewer'] },
  { query: '金币银币怎么换算', gold: ['m-money'], optional: ['p-stone'] },
  { query: 'レインの故郷を焼いたのは誰', gold: ['p-hometown'], optional: ['p-dream'] },
];
