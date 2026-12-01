import type { ChunkEntities } from './chunk-context';
import { totalQuotaWeight } from './chunk-selection';

/**
 * 翻译基底 · 一块的响应按字节预算收口。上下文（段落之外的全部内容）先放、段落后放；
 * 放不下时先裁段落，上下文占了预算的一大半时再收紧上下文。先裁什么、裁到哪里为止、
 * 什么不能裁，只在这里定义；调用方给出预算的数字、把一块组装成自己的响应并量出体积
 * （外部 Agent 的翻译块是 JSON 的 UTF-8 字节数）。
 *
 * 站内翻译的提示词没有整体的大小上限（记忆的字符预算在 chunk-memories），目前只有外部
 * Agent 的翻译块用到这里。
 */

/** 并入章末零头时允许超出预算的比例 */
const TAIL_BYTE_RATIO = 1.05;
/**
 * 这一块之后只会剩下几段零头时（不超过 TINY_TAIL_PARAGRAPHS 段，按段数名额折算），
 * 允许超出预算的比例放宽到这个值：倒数第二块贴近预算时，5% 的余量装不下三五句话，
 * 调用方就要为它们多跑一轮取块与提交。
 */
const TINY_TAIL_BYTE_RATIO = 1.12;
const TINY_TAIL_PARAGRAPHS = 8;
/**
 * 上下文挤得这一块装不下本来能装的段落时，上下文最多占预算的这个比例。上一章末尾是几段
 * 长段落、记忆又带出七八条时，上下文自己就能占满预算，首块只剩三五段正文。
 */
const CONTEXT_BYTE_RATIO = 0.55;
/** 收紧上下文时记忆至少留这么多条（排在前面的最相关） */
const MIN_KEPT_MEMORIES = 2;
/** 收紧上下文时说明的合计额度最少降到这么多字 */
const MIN_TIGHTENED_DESCRIPTION_BUDGET = 150;
/** 收紧上下文最多走这么多步：每步去掉一段衔接、一条记忆，或把说明的额度减半 */
const MAX_TIGHTEN_STEPS = 24;
/** 裁短后再试着多装段落时，最多重新组装这么多次：每次都要重新匹配术语与角色 */
const MAX_REFIT_PROBES = 4;

/** 上下文收紧了多少；都为初始值时表示没有收紧 */
export interface ChunkContextTightening {
  /** 上一章末尾去掉了前面（离本章远的）几段 */
  tailDropped: number;
  /** 本章前文的衔接去掉了前面几段 */
  contextBeforeDropped: number;
  /** 记忆去掉了排在后面的几条 */
  memoriesDropped: number;
  /** 术语与角色的说明合计最多带多少字 */
  descriptionBudget: number;
}

/** 一份组装好的响应有多大 */
export interface ChunkResponseSize {
  /** 整个响应 */
  total: number;
  /** 其中段落列表占的部分 */
  paragraphs: number;
}

/** 上下文里可以收紧的各部分现在占多大 */
export interface ChunkContextSize {
  previousTail: number;
  contextBefore: number;
  memories: number;
  descriptions: number;
}

export interface ChunkBudgetInput<P extends { text: string }, R> {
  /** 按段数上限与字符预算取出的一块（chunk-selection 的 takeChunkWithinLimits） */
  quota: readonly P[];
  /** quota 加上可以并入的章末零头 */
  upper: readonly P[];
  /** upper 是否已经到了本次候选的末尾 */
  reachesEnd: boolean;
  /** 整个响应的预算 */
  byteBudget: number;
  /** 上下文里可以收紧的部分原有多少 */
  context: {
    /** 上一章末尾的段数 */
    previousTail: number;
    /** 本章前文衔接的段数 */
    contextBefore: number;
    /** 记忆的条数 */
    memories: number;
    /** 响应里带不带术语与角色的说明 */
    descriptionsIncluded: boolean;
    /** 说明合计的额度（字数）的初始值 */
    descriptionBudget: number;
  };
  /** 按选定的段落与收紧的程度组装响应 */
  assemble: (selected: readonly P[], tightening: Readonly<ChunkContextTightening>) => R;
  /** 量出一份响应的大小 */
  measure: (response: R) => ChunkResponseSize;
  /** 量出一份响应里可以收紧的各部分的大小（只在收紧上下文时调用） */
  measureContext: (response: R) => ChunkContextSize;
  /** 一个段落在响应里占多大（不含与相邻段落之间的分隔） */
  measureParagraph: (paragraph: P) => number;
}

export interface ChunkBudgetFit<R> {
  /** 最后选定的那份响应 */
  response: R;
  /** 其中的段落数（upper 开头的这么多段） */
  paragraphCount: number;
  /** 上下文收紧的程度 */
  tightening: ChunkContextTightening;
}

interface Assembled<R> {
  response: R;
  count: number;
  size: ChunkResponseSize;
}

/**
 * 按整个响应的字节预算从 upper 的开头选出这一块：
 *
 * 1. 整块放得下就原样给出；并入了章末零头时可以超出预算 5%。
 * 2. 放不下时从开头按字节装段落（至少一段），再按实际带出的上下文试着多装几段。
 * 3. 裁短后这一章只剩几段零头、整块不超出预算 12% 时，宁可略微超出一次给完。
 * 4. 这一块被裁短、上下文又超过预算的 55% 时收紧上下文：每一步收紧当前体积最大、还能再收的
 *    那一部分——上一章末尾与本章前文去掉离得最远的一段（各至少留一段），记忆去掉排在最后的
 *    一条（至少留 2 条），说明的额度减半（最少 150 字）——然后重新选一次。
 *    其余内容（特殊指令、译法、说话风格、标点统计、标题参考）不动。
 */
export function fitChunkToByteBudget<P extends { text: string }, R>(
  input: ChunkBudgetInput<P, R>,
): ChunkBudgetFit<R> {
  const { quota, upper, byteBudget } = input;
  const tightening: ChunkContextTightening = {
    tailDropped: 0,
    contextBeforeDropped: 0,
    memoriesDropped: 0,
    descriptionBudget: input.context.descriptionBudget,
  };
  const assemble = (count: number, from: readonly P[]): Assembled<R> => {
    const response = input.assemble(from.slice(0, count), tightening);
    return { response, count, size: input.measure(response) };
  };

  /**
   * 上下文放不下整块时，从开头起按字节装段落，直到装满预算（至少一段）。
   * 段落之外的体积按整块算：裁短后命中的术语、角色只会更少，实际只会更小。
   */
  const countFittingParagraphs = (full: Assembled<R>): number => {
    let used = full.size.total - full.size.paragraphs + 2;
    let kept = 0;
    for (const paragraph of quota) {
      const size = input.measureParagraph(paragraph) + (kept > 0 ? 1 : 0);
      if (kept > 0 && used + size > byteBudget) break;
      used += size;
      kept += 1;
    }
    return kept;
  };

  /**
   * 裁短这一块。保守地装的那一遍一定放得下，但段落之外的体积是按整块命中的术语、角色算的，
   * 后文才出场的角色会白白占掉预算；所以再在「已经放得下的段数」与「整块」之间折半试探，
   * 按实际带出的上下文找到放得下的最多段数。
   */
  const trimToBudget = (full: Assembled<R>): Assembled<R> => {
    let best = assemble(countFittingParagraphs(full), quota);
    // quota 就是整块时，整块已知放不下
    let ceiling = upper.length === quota.length ? quota.length - 1 : quota.length;
    for (let probe = 0; probe < MAX_REFIT_PROBES && best.count < ceiling; probe++) {
      const candidate = assemble(Math.ceil((best.count + ceiling) / 2), quota);
      if (candidate.size.total <= byteBudget) best = candidate;
      else ceiling = candidate.count - 1;
    }
    return best;
  };

  const select = (): Assembled<R> => {
    const full = assemble(upper.length, upper);
    const limit =
      upper.length > quota.length ? Math.floor(byteBudget * TAIL_BYTE_RATIO) : byteBudget;
    if (full.size.total <= limit) return full;
    const trimmed = trimToBudget(full);
    const leftover = upper.slice(trimmed.count);
    const tinyTail =
      input.reachesEnd &&
      leftover.length > 0 &&
      totalQuotaWeight(leftover) <= TINY_TAIL_PARAGRAPHS &&
      full.size.total <= Math.floor(byteBudget * TINY_TAIL_BYTE_RATIO);
    return tinyTail ? full : trimmed;
  };

  /** 可以收紧的各部分：现在占多大，以及收紧一步的做法（已经到底时为 null） */
  const tighteningSteps = (size: ChunkContextSize) => [
    {
      bytes: size.previousTail,
      apply:
        input.context.previousTail - tightening.tailDropped > 1
          ? () => (tightening.tailDropped += 1)
          : null,
    },
    {
      bytes: size.contextBefore,
      apply:
        input.context.contextBefore - tightening.contextBeforeDropped > 1
          ? () => (tightening.contextBeforeDropped += 1)
          : null,
    },
    {
      bytes: size.memories,
      apply:
        input.context.memories - tightening.memoriesDropped > MIN_KEPT_MEMORIES
          ? () => (tightening.memoriesDropped += 1)
          : null,
    },
    {
      bytes: size.descriptions,
      apply:
        input.context.descriptionsIncluded &&
        tightening.descriptionBudget > MIN_TIGHTENED_DESCRIPTION_BUDGET
          ? () =>
              (tightening.descriptionBudget = Math.max(
                MIN_TIGHTENED_DESCRIPTION_BUDGET,
                Math.floor(tightening.descriptionBudget / 2),
              ))
          : null,
    },
  ];

  /** 按选定的段数收紧上下文；返回是否收紧了什么 */
  const tightenContext = (count: number): boolean => {
    const cap = Math.floor(byteBudget * CONTEXT_BYTE_RATIO);
    let tightened = false;
    for (let step = 0; step < MAX_TIGHTEN_STEPS; step++) {
      const current = assemble(count, upper);
      if (current.size.total - current.size.paragraphs <= cap) break;
      const next = tighteningSteps(input.measureContext(current.response))
        .filter((part) => part.apply !== null && part.bytes > 0)
        .sort((a, b) => b.bytes - a.bytes)[0];
      if (!next?.apply) break;
      next.apply();
      tightened = true;
    }
    return tightened;
  };

  let chosen = select();
  if (chosen.count < upper.length && tightenContext(chosen.count)) chosen = select();
  return { response: chosen.response, paragraphCount: chosen.count, tightening: { ...tightening } };
}

export interface DescriptionLimits {
  /** 一块里说明合计最多带多少字 */
  budget: number;
  /** 每条说明最多带多少字 */
  max: number;
  /** 条目再多，每条说明也至少保留这么多字 */
  min: number;
}

/**
 * 每条说明的截短长度：短说明照常带全，剩下的额度由长说明平分，结果限制在 min..max 之间。
 */
export function resolveDescriptionLimit(
  descriptions: readonly string[],
  limits: DescriptionLimits,
): number {
  const lengths = descriptions.map((d) => Array.from(d).length).sort((a, b) => a - b);
  let remaining = limits.budget;
  for (let i = 0; i < lengths.length; i++) {
    const share = remaining / (lengths.length - i);
    const length = lengths[i]!;
    if (length > share) {
      return Math.max(limits.min, Math.min(limits.max, Math.floor(share)));
    }
    remaining -= length;
  }
  return limits.max;
}

/**
 * 一块命中的术语与角色各带多长的说明。额度只分给确定命中的条目：只靠共用的姓或别名带出来的
 * 角色在场与否并不确定，不带说明，也不占额度。
 */
export function resolveEntityDescriptionLimit(
  entities: Pick<ChunkEntities, 'terms' | 'characters' | 'sharedNameOnly'>,
  limits: DescriptionLimits,
): number {
  const certain = entities.characters.filter((char) => !entities.sharedNameOnly.has(char.id));
  return resolveDescriptionLimit(
    [...entities.terms, ...certain].map((entity) => entity.description ?? ''),
    limits,
  );
}

/** 说明超过 limit 个字时只留开头；truncated 表示截短过（省略号等标记由调用方加） */
export function clipDescription(
  description: string,
  limit: number,
): { text: string; truncated: boolean } {
  const chars = Array.from(description);
  return chars.length <= limit
    ? { text: description, truncated: false }
    : { text: chars.slice(0, limit).join(''), truncated: true };
}
