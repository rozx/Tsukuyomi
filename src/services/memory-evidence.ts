/**
 * 记忆召回用的字面证据：不依赖嵌入模型，由记忆文本与正在翻译的原文直接比对得到。
 *
 * - 原文写法（findSourcePhraseMatch）：翻译约定类的记忆把原文写法单独写出
 *   （「ヴァシリ殿 → 瓦西里阁下」「《別視点》→《另一视角》」），这个写法出现在原文里就该带出。
 *   这类记忆与大段剧情原文的语义相似度很低，只能靠字面触发。
 * - 条目命中（calculateEntityEvidence）：记忆提到了本块出现的术语或角色。
 */
import type { Memory } from 'src/models/memory';

/** 中日韩文连续片段；浊点等组合符跟在字后面时算同一个片段 */
const CJK_RUN =
  /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}々ー〇][\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\p{M}々ー〇]*/gu;
const KATAKANA_RUN = /[\p{Script=Katakana}ー]+/gu;
const KATAKANA_ONLY = /^[\p{Script=Katakana}ー]+$/u;
const KATAKANA_CHAR = /[\p{Script=Katakana}ー]/u;
/**
 * 单独写出的重复符号（如 `(・・)`、`「──」`）：记的是标点、傍点一类写法。
 * 夹在文字中间的（`口吻——景胜`）是说明文字自己的标点，不算。
 */
const STANDALONE_SYMBOL_RUN = /(?<![\p{L}\p{N}])([^\p{L}\p{N}\s])\1+(?![\p{L}\p{N}])/gu;

/** 摘要是检索用的标题，两个字的词也算原文写法 */
const SUMMARY_MIN_PHRASE_LENGTH = 2;
/** 正文里两个字的词在中日文里同形的太多（大人、先生、魔法），至少三个字 */
const CONTENT_MIN_PHRASE_LENGTH = 3;
/** 从说明文字里单独拿出来比对的片假名词至少这么长 */
const KATAKANA_MIN_PHRASE_LENGTH = 3;

export interface SourcePhraseMatch {
  /** 命中的原文写法 */
  phrase: string;
  /** 写法的字数：越长越不可能是巧合 */
  length: number;
  field: 'summary' | 'content';
}

const charLength = (text: string) => Array.from(text).length;

/**
 * 一段记忆文本里可以拿去比对的写法：
 * - 前后是空白、标点或西文的中日文连续片段，整段比对。连在一起写的说明文字
 *   （「王国的称呼约定」）是一整段，不会被拆开去碰原文。
 * - 片段里的片假名词单独再比对一次：中文说明里不会出现片假名，夹在句子中间的
 *   （「最低一级的ホワイト译作…」）同样是原文写法。
 */
function collectPhraseCandidates(text: string, minLength: number): string[] {
  const candidates = new Set<string>();
  for (const [run] of text.matchAll(CJK_RUN)) {
    if (charLength(run) >= minLength) candidates.add(run);
    for (const [katakana] of run.matchAll(KATAKANA_RUN)) {
      if (katakana !== run && charLength(katakana) >= KATAKANA_MIN_PHRASE_LENGTH) {
        candidates.add(katakana);
      }
    }
  }
  return [...candidates];
}

/**
 * 写法是否出现在原文里。纯片假名的写法只从原文里一个片假名词的开头比对：
 * 「クラス」不算出现在「ホワイトクラス」里（那是另一个词的后半），
 * 「ホワイト」「シルバー」算（「〜クラス」「〜ランク」是它们的后缀）。
 */
function occursInSource(phrase: string, sourceText: string): boolean {
  if (!KATAKANA_ONLY.test(phrase)) return sourceText.includes(phrase);
  for (
    let index = sourceText.indexOf(phrase);
    index >= 0;
    index = sourceText.indexOf(phrase, index + 1)
  ) {
    if (index === 0 || !KATAKANA_CHAR.test(sourceText[index - 1]!)) return true;
  }
  return false;
}

// 兼容旧约定中带引号的明确译法和逐项对应的词表，只取原文一侧。
const QUOTED_TRANSLATION =
  /^[「『“"]([\p{L}\p{M}]{1,2})[」』”"]\s*[,，]?\s*(?:[译譯][作成为為]|→|=>|translates as)\s*[「『“"][^」』”"]+[」』”"]$/iu;
// 只移除可明确区分的假名或西文姓名，避免把前面的否定说明当作姓名。
const SPEAKER_PREFIX =
  /^(?:[\p{Script=Katakana}\p{Script=Hiragana}\p{Script=Latin}ー・·]+)?自[称稱]\s*/u;
const PARALLEL_TRANSLATION = /^(.+?)分[别別][译譯][作成为為](.+)$/u;
const SHORT_SOURCE =
  /^[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]{1,2}$/u;

/** 旧词表可能带分类前缀。要求整组都是成对写法，避免把叙述里的单个箭头当约定。 */
function shortMappingSources(rule: string): string[] {
  const list = rule.slice(Math.max(rule.lastIndexOf('：'), rule.lastIndexOf(':')) + 1);
  const entries = list.split(/[,，、]/u);
  if (entries.length < 2) return [];
  const sources: string[] = [];
  for (const entry of entries) {
    const source = /^([\p{L}\p{M}]+)\s*→\s*[\p{L}\p{M}]+$/u.exec(entry.trim())?.[1];
    if (!source) return [];
    if (SHORT_SOURCE.test(source)) sources.push(source);
  }
  return sources;
}

function legacyTranslationSources(content: string): string[] {
  if (/^\s*@(trigger|chapter)\b/mu.test(content)) return [];
  const sources: string[] = [];
  for (const sentence of content.split(/[。；;\n]/u)) {
    const rule = sentence.trim();
    if (rule.includes('→')) sources.push(...shortMappingSources(rule));
    const quoted = QUOTED_TRANSLATION.exec(rule.replace(SPEAKER_PREFIX, ''))?.[1];
    if (quoted) {
      if (SHORT_SOURCE.test(quoted)) sources.push(quoted);
      continue;
    }
    const pair = PARALLEL_TRANSLATION.exec(rule);
    if (!pair) continue;
    const originals = pair[1]!.split(/[,，、]/u).map((term) => term.trim());
    const translations = pair[2]!.split(/[,，、]/u).map((term) => term.trim());
    if (originals.length < 2 || originals.length !== translations.length) continue;
    if (originals.every((term) => SHORT_SOURCE.test(term)) && translations.every(Boolean)) {
      sources.push(...originals);
    }
  }
  return sources;
}

/**
 * 记忆里单独写出的原文写法是否出现在正在翻译的原文里；出现时返回最长的那个写法。
 *
 * @param entityNames 本块命中的术语与角色的原名。名称本身（或它的一部分）不算：
 *   它们已经由术语表、角色表带出，剧情记忆里顺带提到主角的名字不该因此每块都被带出。
 *   比名称更长的写法（「アリア様」）照常算。
 */
export function findSourcePhraseMatch(
  memory: Pick<Memory, 'summary' | 'content'>,
  sourceText: string | undefined,
  entityNames: readonly string[] = [],
  includeLegacyTranslations = false,
): SourcePhraseMatch | null {
  if (!sourceText) return null;
  let best: SourcePhraseMatch | null = null;
  const consider = (phrase: string, field: SourcePhraseMatch['field'], explicit = false) => {
    const length = charLength(phrase);
    if (best && length <= best.length) return;
    if (!explicit && entityNames.some((name) => name.includes(phrase))) return;
    if (!occursInSource(phrase, sourceText)) return;
    best = { phrase, length, field };
  };

  // 先看摘要：同样长的写法优先算在摘要上
  const summary = memory.summary ?? '';
  for (const phrase of collectPhraseCandidates(summary, SUMMARY_MIN_PHRASE_LENGTH)) {
    consider(phrase, 'summary');
  }
  for (const match of summary.matchAll(STANDALONE_SYMBOL_RUN)) {
    const doubled = match[1]! + match[1]!;
    if (!best && sourceText.includes(doubled)) {
      best = { phrase: doubled, length: charLength(doubled), field: 'summary' };
    }
  }
  // 显式触发词允许单字和条目名，仍与摘要和普通写法一起取最长匹配。
  const content = memory.content ?? '';
  for (const match of content.matchAll(/^@trigger[ \t]+(.+)$/gmu)) {
    for (const term of match[1]!.split(/[,，、]/u)) {
      const phrase = term.trim();
      if (phrase) consider(phrase, 'content', true);
    }
  }
  for (const phrase of collectPhraseCandidates(content, CONTENT_MIN_PHRASE_LENGTH)) {
    consider(phrase, 'content');
  }
  if (includeLegacyTranslations) {
    for (const phrase of legacyTranslationSources(content)) consider(phrase, 'content');
  }
  return best;
}

/** 章节标题至少这么长才拿去比对：「序」「一」这样的标题哪条记忆里都可能有 */
const MIN_TITLE_LENGTH = 4;

/**
 * 记忆里是否原样写着正在翻译的这一章的标题（原文标题或译名，整行出现，不分大小写）；
 * 返回对上的那一行。章节梗概类的记忆通常带着章节标题。只做整行比对：
 * 「第五百一十话」不会对上写着「第五百一十六话」的记忆。
 */
export function findChapterTitleMention(
  memory: Pick<Memory, 'summary' | 'content'>,
  chapterTitle: string | undefined,
): string | null {
  if (!chapterTitle) return null;
  const haystack = `${memory.summary ?? ''}\n${memory.content ?? ''}`.toLowerCase();
  for (const line of chapterTitle.split(/\r?\n/)) {
    const title = line.trim();
    if (Array.from(title).length < MIN_TITLE_LENGTH) continue;
    if (haystack.includes(title.toLowerCase())) return title;
  }
  return null;
}

/** 本块出现的一个术语或角色：原名，以及译名、别名等其他写法 */
export interface RecallEntity {
  name: string;
  alternates?: readonly string[];
}

/** 只在正文里提到（没写进摘要）时的折算：摘要说明这条记忆是关于谁的，正文只是顺带提到 */
const CONTENT_MENTION_WEIGHT = 0.6;
/**
 * 计算稀有度时记忆总数的下限。记忆很少的书里，两三条记忆提到同一个角色就占了一半，
 * 按比例算会被当成「谁都提到」；按至少这么多条记忆来算，少量提及仍然算稀有。
 */
const MIN_POOL_FOR_RARITY = 20;

function entityForms(entity: RecallEntity): string[] {
  return [entity.name, ...(entity.alternates ?? [])]
    .map((form) => form?.trim())
    .filter((form): form is string => Boolean(form));
}

/**
 * 每条记忆提到本块条目的程度（与输入下标一一对应，0 表示没提到）。
 *
 * 每个条目按稀有度加权后相加：只有少数记忆提到的角色区分度高；主角几乎每条记忆都提到，
 * 单凭他带不出记忆。摘要里提到按全额计，只在正文里提到按 CONTENT_MENTION_WEIGHT 折算。
 * 原名、译名、别名算同一个条目。
 */
export function calculateEntityEvidence(
  memories: ReadonlyArray<Pick<Memory, 'summary' | 'content'>>,
  entities: readonly RecallEntity[],
): number[] {
  const scores = memories.map(() => 0);
  if (memories.length === 0) return scores;
  for (const entity of entities) {
    const forms = entityForms(entity);
    if (forms.length === 0) continue;
    const mentions = memories.map((memory) => {
      if (forms.some((form) => (memory.summary ?? '').includes(form))) return 1;
      if (forms.some((form) => (memory.content ?? '').includes(form))) {
        return CONTENT_MENTION_WEIGHT;
      }
      return 0;
    });
    const documentFrequency = mentions.filter((weight) => weight > 0).length;
    if (documentFrequency === 0) continue;
    const rarity = rarityOf(documentFrequency, memories.length);
    mentions.forEach((weight, index) => {
      scores[index]! += weight * rarity;
    });
  }
  return scores;
}

/** 平滑后的逆文档频率：只有一条记忆提到时为 1，提到的记忆越多越接近 0 */
function rarityOf(documentFrequency: number, memoryCount: number): number {
  const pool = Math.max(memoryCount, MIN_POOL_FOR_RARITY) + 1;
  return Math.max(0, Math.log(pool / documentFrequency) / Math.log(pool));
}

const WORD_RUN = /[\p{L}\p{N}][\p{L}\p{N}\p{M}]*/gu;
/** 查询里的词在任何记忆里都没出现时，按这个权重计入分母：没对上的部分只轻微拉低得分 */
const ABSENT_TERM_WEIGHT = 0.25;

function normalizeForOverlap(text: string): string {
  return text
    .replace(/[\uff01-\uff5e]/g, (char) => String.fromCharCode(char.charCodeAt(0) - 0xfee0))
    .toLowerCase();
}

/** 查询拆成比对用的词：中日文按相邻两个字，西文按单词（至少两个字符） */
function queryTerms(query: string): string[] {
  const terms = new Set<string>();
  const normalized = normalizeForOverlap(query);
  for (const [run] of normalized.matchAll(CJK_RUN)) {
    const chars = Array.from(run);
    for (let index = 0; index + 1 < chars.length; index++) {
      terms.add(chars[index]! + chars[index + 1]!);
    }
  }
  for (const [word] of normalized.replace(CJK_RUN, ' ').matchAll(WORD_RUN)) {
    if (Array.from(word).length >= 2) terms.add(word);
  }
  return [...terms];
}

/**
 * 搜索查询与每条记忆文本的字面重合程度（与输入下标一一对应，范围 [0, 1]）。
 *
 * 自然语言提问（「分身死了会怎么样」）与记忆摘要（「分身术的代价…」）往往只有一两个词相同，
 * 要求整句连续出现就什么也搜不到。这里把查询拆成词，每个词按稀有度加权：
 * 得分 = 记忆里出现的词的权重 ÷ 查询全部词的权重。摘要里出现按全额计，
 * 只在正文里出现按 CONTENT_MENTION_WEIGHT 折算；任何记忆里都没有的词只按很小的权重计入分母。
 */
export function calculateQueryOverlap(
  memories: ReadonlyArray<Pick<Memory, 'summary' | 'content'>>,
  query: string | undefined,
): number[] {
  const scores = memories.map(() => 0);
  const terms = queryTerms(query ?? '');
  if (memories.length === 0 || terms.length === 0) return scores;
  const texts = memories.map((memory) => ({
    summary: normalizeForOverlap(memory.summary ?? ''),
    content: normalizeForOverlap(memory.content ?? ''),
  }));
  let totalWeight = 0;
  for (const term of terms) {
    const mentions = texts.map((text) =>
      text.summary.includes(term) ? 1 : text.content.includes(term) ? CONTENT_MENTION_WEIGHT : 0,
    );
    const documentFrequency = mentions.filter((weight) => weight > 0).length;
    if (documentFrequency === 0) {
      totalWeight += ABSENT_TERM_WEIGHT;
      continue;
    }
    const rarity = rarityOf(documentFrequency, memories.length);
    totalWeight += rarity;
    mentions.forEach((weight, index) => {
      scores[index]! += weight * rarity;
    });
  }
  return totalWeight > 0 ? scores.map((score) => Math.min(1, score / totalWeight)) : scores;
}
