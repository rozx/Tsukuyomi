import Fuse from 'fuse.js';
import type { Terminology, CharacterSetting } from 'src/models/novel';
import { getCharacterNameVariants } from './novel-utils';

// 转义正则表达式特殊字符
export function escapeRegex(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

const FURIGANA_CONTENT_RE = /^[ぁ-ゖゟァ-ヺー・･゛゜ゝゞヽヾ]+$/u;

function isKanjiChar(char: string | undefined): boolean {
  if (!char) return false;
  const code = char.charCodeAt(0);
  return (
    (code >= 0x4e00 && code <= 0x9fff) ||
    (code >= 0x3400 && code <= 0x4dbf) ||
    (code >= 0xf900 && code <= 0xfaff)
  );
}

function resolveFuriganaSpan(text: string, startIndex: number): number | null {
  const openChar = text[startIndex];
  if (openChar !== '（' && openChar !== '(') {
    return null;
  }

  const closeChar = openChar === '（' ? '）' : ')';
  const endIndex = text.indexOf(closeChar, startIndex + 1);
  if (endIndex === -1) {
    return null;
  }

  const innerText = text.slice(startIndex + 1, endIndex).trim();
  if (!innerText || !FURIGANA_CONTENT_RE.test(innerText)) {
    return null;
  }

  const previousChar = text[startIndex - 1];
  if (!isKanjiChar(previousChar)) {
    return null;
  }

  return endIndex;
}

/**
 * 去除文本中的注音（括号内的假名）
 * 例如：鵜（う）飼（かい）→ 鵜飼
 * @param text 原始文本
 * @returns 去除注音后的文本
 */
export function removeFurigana(text: string): string {
  if (!text) return text;

  const result: string[] = [];
  for (let index = 0; index < text.length; index++) {
    const furiganaEndIndex = resolveFuriganaSpan(text, index);
    if (furiganaEndIndex !== null) {
      index = furiganaEndIndex;
      continue;
    }

    const char = text[index];
    if (char !== undefined) {
      result.push(char);
    }
  }

  return result.join('');
}

/**
 * 去除注音并返回位置映射
 * 映射：去除注音后的文本中的每个位置对应到原始文本中的位置
 * @param text 原始文本
 * @returns { textWithoutFurigana: string, positionMap: number[], lengthMap: number[] }
 */
export interface FuriganaMapResult {
  textWithoutFurigana: string;
  positionMap: number[];
  lengthMap: number[];
}

/**
 * 去除注音并返回位置映射
 * 映射：去除注音后的文本中的每个位置对应到原始文本中的位置
 * @param text 原始文本
 * @returns { textWithoutFurigana: string, positionMap: number[], lengthMap: number[] }
 */
function removeFuriganaWithMap(text: string): FuriganaMapResult {
  const textWithoutFurigana: string[] = [];
  const positionMap: number[] = []; // 去除注音后文本中的每个位置对应的原始文本位置
  const lengthMap: number[] = []; // 去除注音后文本中的每个位置对应的原始文本长度
  let originalIndex = 0;

  while (originalIndex < text.length) {
    const char = text[originalIndex];
    if (!char) break;

    const furiganaEndIndex = resolveFuriganaSpan(text, originalIndex);
    if (furiganaEndIndex !== null) {
      originalIndex = furiganaEndIndex + 1;
      continue;
    }

    // 不是注音，添加到结果中
    textWithoutFurigana.push(char);
    positionMap.push(originalIndex);

    // 计算这个字符到下一个非注音字符之间的长度（包括注音）
    let charLength = 1;
    let nextIndex = originalIndex + 1;
    while (nextIndex < text.length) {
      const nextFuriganaEndIndex = resolveFuriganaSpan(text, nextIndex);
      if (nextFuriganaEndIndex === null) {
        break;
      }

      charLength += nextFuriganaEndIndex - nextIndex + 1;
      nextIndex = nextFuriganaEndIndex + 1;
    }
    lengthMap.push(charLength);

    originalIndex++;
  }

  return {
    textWithoutFurigana: textWithoutFurigana.join(''),
    positionMap,
    lengthMap,
  };
}

/**
 * 根据位置/长度映射，将去注音文本中的正则匹配位置还原到原始文本。
 * @param text 原始文本
 * @param matchedText 去注音文本里匹配到的子串
 * @param matchIndex 去注音文本里的匹配起点
 * @param positionMap 去注音 → 原始位置映射
 * @param lengthMap 去注音 → 原始长度映射（含注音）
 */
function mapMatchToOriginal(
  text: string,
  matchedText: string,
  matchIndex: number,
  positionMap: number[],
  lengthMap: number[],
): { originalIndex: number; originalLength: number; matchedOriginalText: string } {
  const originalIndex = positionMap[matchIndex] ?? matchIndex;
  let originalLength = 0;
  for (let i = 0; i < matchedText.length; i++) {
    originalLength += lengthMap[matchIndex + i] ?? 1;
  }
  const matchedOriginalText = text.substring(originalIndex, originalIndex + originalLength);
  return { originalIndex, originalLength, matchedOriginalText };
}

/**
 * 将一组名称构建成按长度降序的交替正则，优先匹配较长名称。
 */
function buildNameAlternationRegex(validNames: Set<string>): RegExp {
  const sortedNames = Array.from(validNames).sort((a, b) => b.length - a.length);
  const namePatterns = sortedNames.map((name) => escapeRegex(name)).join('|');
  return new RegExp(`(${namePatterns})`, 'g');
}

export interface MatchResult<T> {
  item: T;
  matchedName: string;
  index: number;
  length: number;
  type: 'term' | 'character';
  matchedText?: string; // 原始文本中的匹配内容（包含注音）
}

export interface HighlightNode {
  type: 'text' | 'term' | 'character';
  content: string;
  term?: Terminology;
  character?: CharacterSetting;
  characters?: CharacterSetting[]; // 当文本匹配多个角色时，包含所有匹配的角色
}

/**
 * 在文本中查找术语
 * @param text 文本
 * @param terms 术语列表
 * @returns 匹配结果数组
 */
/**
 * 在文本中查找术语
 * @param text 文本
 * @param terms 术语列表
 * @param parsedText 可选的预解析文本（避免重复解析）
 * @returns 匹配结果数组
 */
export function matchTermsInText(
  text: string,
  terms: Terminology[],
  parsedText?: FuriganaMapResult,
): MatchResult<Terminology>[] {
  if (!text || !terms || terms.length === 0) {
    return [];
  }

  const matches: MatchResult<Terminology>[] = [];

  // 创建名称到术语的映射
  const termMap = new Map<string, Terminology>();
  // 过滤掉无效名称并去重
  const validNames = new Set<string>();

  for (const term of terms) {
    if (term.name && term.name.trim()) {
      const trimmedName = term.name.trim();
      validNames.add(trimmedName);
      termMap.set(trimmedName, term);
    }
  }

  if (validNames.size === 0) return [];

  // 按长度降序排序，优先匹配较长的名称
  const regex = buildNameAlternationRegex(validNames);

  // 在去除注音的文本中匹配，并使用位置映射
  const { textWithoutFurigana, positionMap, lengthMap } = parsedText || removeFuriganaWithMap(text);

  let match: RegExpExecArray | null;
  while ((match = regex.exec(textWithoutFurigana)) !== null) {
    const matchedText = match[0];
    const term = termMap.get(matchedText);
    if (term) {
      // 使用位置映射将匹配位置转换回原始文本中的位置（含注音长度）
      const { originalIndex, originalLength, matchedOriginalText } = mapMatchToOriginal(
        text,
        matchedText,
        match.index,
        positionMap,
        lengthMap,
      );
      matches.push({
        item: term,
        matchedName: matchedText,
        index: originalIndex,
        length: originalLength,
        type: 'term',
        matchedText: matchedOriginalText,
      });
    }
  }

  return matches;
}

/**
 * 在文本中查找角色（包括别名和变体）
 * @param text 文本
 * @param characters 角色列表
 * @param contextScores 可选的上下文得分（用于消歧义），通常是整章或整卷的统计
 * @returns 匹配结果数组
 */
/**
 * 内部辅助函数：扫描文本中的角色匹配
 */
function scanCharacterMatches(
  text: string,
  characters: CharacterSetting[],
  parsedText?: FuriganaMapResult,
) {
  if (!text || !characters || characters.length === 0) {
    return {
      rawMatches: [],
      localScores: new Map<string, number>(),
      nameToCharsMap: new Map<string, CharacterSetting[]>(),
    };
  }

  // 1. 构建名称到角色的映射（一对多）
  const nameToCharsMap = new Map<string, CharacterSetting[]>();
  const validNames = new Set<string>();

  const getAliasNameVariants = (aliasName: string | undefined): string[] => {
    const trimmed = aliasName?.trim();
    if (!trimmed) return [];

    const variants = new Set<string>([trimmed]);
    const noSeparator = trimmed.replace(/[\s\u3000・.,]+/g, '');
    if (noSeparator) {
      variants.add(noSeparator);
    }

    const noFurigana = removeFurigana(trimmed);
    if (noFurigana) {
      variants.add(noFurigana);
    }

    const noFuriganaNoSeparator = noFurigana.replace(/[\s\u3000・.,]+/g, '');
    if (noFuriganaNoSeparator) {
      variants.add(noFuriganaNoSeparator);
    }

    return Array.from(variants);
  };

  for (const char of characters) {
    // 主名称使用完整变体生成（含姓名拆分）；别名只做轻量归一化，不做姓/名拆分
    const aliasNames: string[] = (char.aliases || []).flatMap((alias) =>
      getAliasNameVariants(alias.name),
    );
    const allNames = new Set([...getCharacterNameVariants(char.name), ...aliasNames]);

    for (const name of allNames) {
      if (name && name.trim()) {
        const trimmedName = name.trim();
        validNames.add(trimmedName);

        if (!nameToCharsMap.has(trimmedName)) {
          nameToCharsMap.set(trimmedName, []);
        }
        nameToCharsMap.get(trimmedName)?.push(char);
      }
    }
  }

  if (validNames.size === 0) {
    return {
      rawMatches: [],
      localScores: new Map<string, number>(),
      nameToCharsMap,
    };
  }

  // 2. 准备正则匹配
  const regex = buildNameAlternationRegex(validNames);

  // 在去除注音的文本中匹配，并使用位置映射
  const { textWithoutFurigana, positionMap, lengthMap } = parsedText || removeFuriganaWithMap(text);

  // 3. 扫描匹配并计算得分
  const rawMatches: { name: string; index: number; length: number; matchedText: string }[] = [];
  const localScores = new Map<string, number>();

  let match: RegExpExecArray | null;
  while ((match = regex.exec(textWithoutFurigana)) !== null) {
    const matchedText = match[0];
    const { originalIndex, originalLength, matchedOriginalText } = mapMatchToOriginal(
      text,
      matchedText,
      match.index,
      positionMap,
      lengthMap,
    );
    rawMatches.push({
      name: matchedText,
      index: originalIndex,
      length: originalLength,
      matchedText: matchedOriginalText,
    });

    const possibleChars = nameToCharsMap.get(matchedText);
    if (possibleChars) {
      for (const char of possibleChars) {
        const currentScore = localScores.get(char.id) || 0;
        localScores.set(char.id, currentScore + 1);
      }
    }
  }

  return { rawMatches, localScores, nameToCharsMap };
}

/**
 * 在文本中查找角色（包括别名和变体）
 * @param text 文本
 * @param characters 角色列表
 * @param contextScores 可选的上下文得分（用于消歧义），通常是整章或整卷的统计
 * @param parsedText 可选的预解析文本
 * @returns 匹配结果数组
 */
/**
 * 按（上下文得分 + 本地得分）的合计降序排序。
 * 同时被 matchCharactersInText 的候选排序和 calculateCharacterScores 的位置列表排序共用。
 */
function compareByCombinedScore(
  a: { id: string },
  b: { id: string },
  contextScores: Map<string, number> | undefined,
  localScores: Map<string, number>,
): number {
  const contextScoreA = contextScores?.get(a.id) || 0;
  const contextScoreB = contextScores?.get(b.id) || 0;
  const localScoreA = localScores.get(a.id) || 0;
  const localScoreB = localScores.get(b.id) || 0;
  return contextScoreB + localScoreB - (contextScoreA + localScoreA);
}

export function matchCharactersInText(
  text: string,
  characters: CharacterSetting[],
  contextScores?: Map<string, number>,
  parsedText?: FuriganaMapResult,
): MatchResult<CharacterSetting>[] {
  const { rawMatches, localScores, nameToCharsMap } = scanCharacterMatches(
    text,
    characters,
    parsedText,
  );

  if (rawMatches.length === 0) return [];

  // 4. 构建最终结果 - 包含所有匹配的角色，而不只是得分最高的
  // 对于每个匹配位置，返回所有可能的角色
  const matches: MatchResult<CharacterSetting>[] = [];

  for (const raw of rawMatches) {
    const possibleChars = nameToCharsMap.get(raw.name);
    if (possibleChars && possibleChars.length > 0) {
      // 如果有多个可能的角色，按得分排序（用于后续显示顺序）
      // 但返回所有匹配的角色，而不仅仅是得分最高的
      const sortedChars = [...possibleChars].sort((a, b) =>
        compareByCombinedScore(a, b, contextScores, localScores),
      );

      // 为每个匹配的角色创建一个 MatchResult
      for (const char of sortedChars) {
        matches.push({
          item: char,
          matchedName: raw.name,
          index: raw.index,
          length: raw.length,
          type: 'character',
          matchedText: raw.matchedText,
        });
      }
    }
  }

  return matches;
}

/**
 * 计算文本中各角色的出现得分（不返回匹配详情，仅用于统计上下文）
 * @param text 文本
 * @param characters 角色列表
 * @returns Map<characterId, score>
 */
/**
 * 计算文本中各角色的出现得分（不返回匹配详情，仅用于统计上下文）
 * @param text 文本
 * @param characters 角色列表
 * @param parsedText 可选的预解析文本
 * @returns Map<characterId, score>
 */
export function calculateCharacterScores(
  text: string,
  characters: CharacterSetting[],
  parsedText?: FuriganaMapResult,
): Map<string, number> {
  // 复用扫描逻辑
  return scanCharacterMatches(text, characters, parsedText).localScores;
}

/**
 * 查找并处理所有匹配项（术语和角色），解决重叠问题，返回用于高亮的节点列表
 * @param text 文本
 * @param terms 术语列表
 * @param characters 角色列表
 * @param contextScores 可选的上下文得分
 * @returns 高亮节点数组
 */
export function parseTextForHighlighting(
  text: string,
  terms: Terminology[] = [],
  characters: CharacterSetting[] = [],
  contextScores?: Map<string, number>,
): HighlightNode[] {
  if (!text) return [];

  // 预解析注音，避免多次解析
  const parsedText = removeFuriganaWithMap(text);

  const allMatches: MatchResult<Terminology | CharacterSetting>[] = [
    ...matchTermsInText(text, terms, parsedText),
    ...matchCharactersInText(text, characters, contextScores, parsedText),
  ];

  if (allMatches.length === 0) {
    return [{ type: 'text', content: text }];
  }

  // 统计本地角色命中次数，用于同位置多角色的排序
  const localScores = computeLocalCharacterScores(allMatches);

  // 先按 index 升序、同 index 下长度降序（优先保留较长匹配）
  allMatches.sort((a, b) => (a.index !== b.index ? a.index - b.index : b.length - a.length));

  // 合并相同位置（相同 index + length）的多角色匹配
  const positionMap = groupMatchesByPosition(allMatches);

  // 对每个位置的角色列表按「上下文 + 本地」得分降序排序
  sortCharactersWithinPosition(positionMap, contextScores, localScores);

  // 过滤不同位置之间的重叠
  const filteredMatches = filterOverlappingMatches(positionMap);

  return buildHighlightNodes(text, filteredMatches);
}

/** 统计 character 类型匹配的出现次数 */
function computeLocalCharacterScores(
  allMatches: MatchResult<Terminology | CharacterSetting>[],
): Map<string, number> {
  const localScores = new Map<string, number>();
  for (const match of allMatches) {
    if (match.type !== 'character') continue;
    const char = match.item as CharacterSetting;
    localScores.set(char.id, (localScores.get(char.id) || 0) + 1);
  }
  return localScores;
}

interface PositionEntry {
  match: MatchResult<Terminology | CharacterSetting>;
  characters: CharacterSetting[];
}

/** 按 index-length 合并相同位置的多角色匹配；术语位置不合并 */
function groupMatchesByPosition(
  allMatches: MatchResult<Terminology | CharacterSetting>[],
): Map<string, PositionEntry> {
  const positionMap = new Map<string, PositionEntry>();
  for (const match of allMatches) {
    const positionKey = `${match.index}-${match.length}`;
    if (match.type === 'character') {
      const char = match.item as CharacterSetting;
      const existing = positionMap.get(positionKey);
      if (existing) {
        const charIdSet = new Set(existing.characters.map((c) => c.id));
        if (!charIdSet.has(char.id)) existing.characters.push(char);
      } else {
        positionMap.set(positionKey, { match, characters: [char] });
      }
    } else {
      positionMap.set(positionKey, { match, characters: [] });
    }
  }
  return positionMap;
}

/** 对每个位置内 ≥2 个角色按（上下文 + 本地）得分降序排序 */
function sortCharactersWithinPosition(
  positionMap: Map<string, PositionEntry>,
  contextScores: Map<string, number> | undefined,
  localScores: Map<string, number>,
): void {
  for (const entry of positionMap.values()) {
    if (entry.characters.length > 1) {
      // 按得分降序排序（出现次数多的在前）
      entry.characters.sort((a, b) => compareByCombinedScore(a, b, contextScores, localScores));
    }
  }
}

/** 判断两段 [start, end) 区间是否重叠（允许相邻） */
function rangesOverlap(startA: number, endA: number, startB: number, endB: number): boolean {
  return (
    (startA >= startB && startA < endB) ||
    (endA > startB && endA <= endB) ||
    (startA <= startB && endA >= endB)
  );
}

/** 过滤不同位置之间的重叠（保留先出现的匹配） */
function filterOverlappingMatches(positionMap: Map<string, PositionEntry>): PositionEntry[] {
  const filteredMatches: PositionEntry[] = [];
  for (const entry of positionMap.values()) {
    const currentEnd = entry.match.index + entry.match.length;
    const hasOverlap = filteredMatches.some((existing) => {
      const existingEnd = existing.match.index + existing.match.length;
      // 允许相同位置的多角色
      if (
        entry.match.index === existing.match.index &&
        entry.match.length === existing.match.length
      ) {
        return false;
      }
      return rangesOverlap(entry.match.index, currentEnd, existing.match.index, existingEnd);
    });
    if (!hasOverlap) filteredMatches.push(entry);
  }
  filteredMatches.sort((a, b) => a.match.index - b.match.index);
  return filteredMatches;
}

/** 将匹配区间与其间的普通文本组装成 HighlightNode 数组 */
function buildHighlightNodes(text: string, filteredMatches: PositionEntry[]): HighlightNode[] {
  const nodes: HighlightNode[] = [];
  let lastIndex = 0;
  for (const entry of filteredMatches) {
    const match = entry.match;
    if (match.index > lastIndex) {
      nodes.push({ type: 'text', content: text.substring(lastIndex, match.index) });
    }
    if (match.type === 'term') {
      nodes.push(buildTermNode(text, match as MatchResult<Terminology>, entry.characters));
    } else if (entry.characters.length > 0) {
      nodes.push(
        buildCharacterNode(text, match as MatchResult<CharacterSetting>, entry.characters),
      );
    }
    lastIndex = match.index + match.length;
  }
  if (lastIndex < text.length) {
    nodes.push({ type: 'text', content: text.substring(lastIndex) });
  }
  return nodes;
}

/** 构造 term 节点，使用 matchedText（若存在）否则回退到原文切片 */
function buildTermNode(
  text: string,
  match: MatchResult<Terminology>,
  characters: CharacterSetting[],
): HighlightNode {
  const content =
    match.matchedText ||
    Array.from(text)
      .slice(match.index, match.index + match.length)
      .join('');
  return {
    type: 'term',
    content,
    term: match.item,
    ...(characters.length > 0 ? { characters } : {}),
  };
}

/** 构造 character 节点；首个角色进 character 字段以向后兼容 */
function buildCharacterNode(
  text: string,
  match: MatchResult<CharacterSetting>,
  characters: CharacterSetting[],
): HighlightNode {
  const content =
    match.matchedText ||
    Array.from(text)
      .slice(match.index, match.index + match.length)
      .join('');
  const firstCharacter = characters[0];
  return {
    type: 'character',
    content,
    ...(firstCharacter ? { character: firstCharacter } : {}),
    characters,
  };
}

/**
 * 带记忆化的高亮解析
 *
 * 使用 WeakMap 缓存 (terms, characters) 到每个文本解析结果的映射：
 * - 外层 WeakMap<Terminology[]> — 按术语数组引用索引
 * - 中层 WeakMap<CharacterSetting[]> — 按角色数组引用索引
 * - 内层 Map<text, HighlightNode[]> — 实际的解析结果缓存（带 FIFO 淘汰）
 *
 * 当上游稳定了术语/角色数组引用（见 BookDetailsPage 中的 stableTerminologies），
 * 同一章节的所有段落在后续重渲染时都能命中缓存，彻底消除高亮重解析开销。
 * 当术语/角色变化时，旧的 WeakMap 条目会被自动 GC。
 *
 * 注意：避免传入临时字面量数组（如 `props.terms || []`），否则会绕过缓存。
 */
const PARSE_HIGHLIGHT_CACHE_MAX = 5000;
const parseHighlightMemo = new WeakMap<
  Terminology[],
  WeakMap<CharacterSetting[], Map<string, HighlightNode[]>>
>();

export function parseTextForHighlightingMemoized(
  text: string,
  terms: Terminology[],
  characters: CharacterSetting[],
): HighlightNode[] {
  if (!text) return [];

  let charsMap = parseHighlightMemo.get(terms);
  if (!charsMap) {
    charsMap = new WeakMap<CharacterSetting[], Map<string, HighlightNode[]>>();
    parseHighlightMemo.set(terms, charsMap);
  }

  let textMap = charsMap.get(characters);
  if (!textMap) {
    textMap = new Map<string, HighlightNode[]>();
    charsMap.set(characters, textMap);
  }

  const cached = textMap.get(text);
  if (cached) return cached;

  const result = parseTextForHighlighting(text, terms, characters);

  // FIFO 淘汰：避免内存无限增长
  if (textMap.size >= PARSE_HIGHLIGHT_CACHE_MAX) {
    const firstKey = textMap.keys().next().value;
    if (firstKey !== undefined) {
      textMap.delete(firstKey);
    }
  }
  textMap.set(text, result);
  return result;
}

/**
 * 获取文本中包含的所有唯一术语
 * @param text 文本
 * @param terms 术语列表
 * @returns 唯一的术语列表
 */
export function findUniqueTermsInText(text: string, terms: Terminology[]): Terminology[] {
  const matches = matchTermsInText(text, terms);
  const uniqueMap = new Map<string, Terminology>();
  matches.forEach((m) => uniqueMap.set(m.item.id, m.item));
  return Array.from(uniqueMap.values());
}

/**
 * 获取文本中包含的所有唯一角色
 * 当同一文本可以匹配多个角色时，会返回所有匹配的角色（而不仅仅是得分最高的）
 * @param text 文本
 * @param characters 角色列表
 * @param contextScores 可选的上下文得分
 * @returns 唯一的角色列表（按出现次数排序，出现次数多的在前）
 */
export function findUniqueCharactersInText(
  text: string,
  characters: CharacterSetting[],
  contextScores?: Map<string, number>,
): CharacterSetting[] {
  // matchCharactersInText 现在会返回所有匹配的角色，包括同一文本匹配多个角色的情况
  const matches = matchCharactersInText(text, characters, contextScores);

  // 计算每个角色的出现次数（用于排序）
  const characterCounts = new Map<string, number>();
  const characterMap = new Map<string, CharacterSetting>();

  // 遍历所有匹配，提取唯一角色并统计出现次数
  // 如果同一文本匹配多个角色，所有匹配的角色都会被包含
  matches.forEach((m) => {
    const charId = m.item.id;
    characterMap.set(charId, m.item);
    characterCounts.set(charId, (characterCounts.get(charId) || 0) + 1);
  });

  // 按出现次数排序（出现次数多的在前）
  const uniqueCharacters = Array.from(characterMap.values()).sort((a, b) => {
    const countA = characterCounts.get(a.id) || 0;
    const countB = characterCounts.get(b.id) || 0;

    // 如果出现次数相同，使用上下文得分作为次要排序依据
    if (countA === countB) {
      const contextScoreA = contextScores?.get(a.id) || 0;
      const contextScoreB = contextScores?.get(b.id) || 0;
      return contextScoreB - contextScoreA;
    }

    return countB - countA;
  });

  return uniqueCharacters;
}

/** 近似匹配的结果：原文里有一处与名称非常接近但不完全相同的写法 */
export interface NearNameMatch<T> {
  item: T;
  /** 被近似匹配到的名称（术语名、角色全名或别名） */
  name: string;
  /** 原文里的实际写法（多字、少字时是大致位置的片段） */
  matchedText: string;
}

/** 名称至少这么长才做近似匹配：更短的名称差一个字就是另一个词，误报太多 */
const NEAR_MATCH_MIN_LENGTH = 4;
/**
 * 模糊匹配的阈值。Fuse 的得分约等于「差错数 ÷ 查询长度」，0.3 与全文搜索
 * （full-text-index-service）一致：4～6 个字容许 1 处差错，7 个字以上容许 2 处，
 * 越长容错越多；不足 4 个字时实际上要求完全一致。
 */
export const FUZZY_MATCH_THRESHOLD = 0.3;
const NEAR_MATCH_WORD_CHAR = /[\p{L}\p{N}]/u;
const NEAR_MATCH_NAME_SEPARATORS = /[\s\u3000・･]+/g;

function stripNameSeparators(name: string): string {
  return name.replace(NEAR_MATCH_NAME_SEPARATORS, '');
}

/**
 * 根据 Fuse 给出的命中区间，取出原文里对应名称的那一段。
 * Fuse 只标出字符相同的区间：用第一段在名称里的位置反推这一段的起点，再取与名称等长的片段。
 */
function locateNearText(
  text: string,
  name: string,
  indices: ReadonlyArray<readonly [number, number]>,
): { text: string; start: number } | null {
  const first = indices[0];
  if (!first) return null;
  const piece = text.slice(first[0], first[1] + 1);
  const start = Math.max(0, first[0] - Math.max(0, name.indexOf(piece)));
  const located = text.slice(start, start + name.length);
  return located ? { text: located, start } : null;
}

const HIRAGANA_CHAR = /[\u3041-\u3096]/;
/** 片假名（含长音符号）：连在一起的片假名是同一个词 */
const KATAKANA_CHAR = /[\u30A1-\u30FA\u30FC-\u30FF]/;

function isKatakanaChar(char: string | undefined): boolean {
  return char !== undefined && KATAKANA_CHAR.test(char);
}

function isHiraganaChar(char: string | undefined): boolean {
  return char !== undefined && HIRAGANA_CHAR.test(char);
}

/** 纯片假名名称不超过这个长度时，首字不同的写法不算近似：共用词尾的词太多 */
const SHORT_KATAKANA_NAME_LENGTH = 4;

function isAllKatakana(name: string): boolean {
  return Array.from(name).every((char) => KATAKANA_CHAR.test(char));
}

/**
 * 等长的片段与名称相比是不是整体错开了一位：原文多一个字（extra）或少一个字（missing）。
 * 这时片段从出错的位置起全部对不上，逐字对比没有意义。
 */
function shiftedVariantKind(
  candidate: string,
  name: string,
  firstMismatch: number,
): 'extra' | 'missing' | null {
  const last = name.length - 1;
  if (candidate.slice(firstMismatch + 1) === name.slice(firstMismatch, last)) return 'extra';
  if (candidate.slice(firstMismatch, last) === name.slice(firstMismatch + 1)) return 'missing';
  return null;
}

/**
 * 多一个字、少一个字的写法是否仍像同一个词：
 * - 多出来的字是平假名、名称在那一带又没有平假名：多半是助词，前后是两个词
 *   （「フィンはフィン」之于「フィンフィン」）。夹在汉字之间的「の」除外，那是名称常见的异写
 *   （聖銀の騎士団 / 聖銀騎士団）；片假名之间的「の」仍是两个词。
 * - 这个写法的首尾是片假名、外侧还紧挨着片假名：它嵌在更长的片假名词里，是另一个词
 *   （「アリアンロッド」开头的「アリア」之于「アリシア」）。
 * - 少的是平假名（「の」除外），名称里它所在的那一段平假名少了它之后最多只剩一个字：
 *   单个假名分不清是名称的一部分还是前一个词的词尾、助词
 *   （「やっぱりユズ」的「りユズ」之于「りおユズ」）。
 */
function isPlausibleShift(
  kind: 'extra' | 'missing',
  located: { text: string; start: number },
  name: string,
  source: string,
  firstMismatch: number,
): boolean {
  if (kind === 'extra') {
    const extra = located.text[firstMismatch]!;
    if (HIRAGANA_CHAR.test(extra)) {
      const before = located.text[firstMismatch - 1];
      const after = located.text[firstMismatch + 1];
      const besideHiragana = isHiraganaChar(before) || isHiraganaChar(after);
      const joinsWords = extra === 'の' && !isKatakanaChar(before) && !isKatakanaChar(after);
      if (!besideHiragana && !joinsWords) return false;
    }
  }
  if (kind === 'missing' && leavesLoneHiragana(name, firstMismatch)) return false;
  // 这个写法在原文里实际占的范围：多一个字时比名称长一位，少一个字时短一位
  const end = located.start + name.length + (kind === 'extra' ? 1 : -1);
  const runsOnBefore =
    isKatakanaChar(source[located.start]) && isKatakanaChar(source[located.start - 1]);
  const runsOnAfter = isKatakanaChar(source[end - 1]) && isKatakanaChar(source[end]);
  return !runsOnBefore && !runsOnAfter;
}

/** 名称里第 index 个字是平假名（「の」除外），并且它所在的那一段平假名不超过两个字 */
function leavesLoneHiragana(name: string, index: number): boolean {
  const missing = name[index];
  if (!isHiraganaChar(missing) || missing === 'の') return false;
  let from = index;
  while (isHiraganaChar(name[from - 1])) from--;
  let to = index;
  while (isHiraganaChar(name[to + 1])) to++;
  return to - from + 1 <= 2;
}

/**
 * 命中的片段是否像是「同一个词写错了字」。片段里夹着名称里没有的标点或空白时不算。
 * 另外在片段与名称逐字对得上、只是其中几个字不同时再判断两条（多字、少字时片段是错位的，
 * 逐字对比没有意义）：
 * - 名称里是汉字或片假名、原文里却是平假名：多半是名称的一部分后面跟了助词
 *   （如「向こう側」之于「向こうに」、「ユニコーン幼女」之于「ユニコーンとス」），而不是错字。
 * - 差的是首字或尾字，原文里那个字与片段外侧紧挨的字同为汉字或同为片假名：片段切开了另一个词，
 *   只是与名称共用前缀或后缀（如「分身の術」之于「分身の記憶」的「分身の記」、
 *   「シスター」之于「モンスター」的「ンスター」），而不是错字。
 * - 名称是不超过 4 个字的纯片假名、差的是首字：共用词尾的另一个词（「シスター」之于「ミスター」）。
 */
function isPlausibleVariant(
  located: { text: string; start: number },
  name: string,
  source: string,
): boolean {
  const candidate = located.text;
  // 片段里夹着名称里没有的标点或空白：它跨过了词的边界（如「アリア、」之于「アリシア」）
  for (const char of candidate) {
    if (!NEAR_MATCH_WORD_CHAR.test(char) && !name.includes(char)) return false;
  }
  if (candidate.length !== name.length) return true;
  const mismatches: number[] = [];
  for (let i = 0; i < name.length; i++) {
    if (candidate[i] !== name[i]) mismatches.push(i);
  }
  if (mismatches.length === 0) return true;
  const shift = mismatches.length > 1 ? shiftedVariantKind(candidate, name, mismatches[0]!) : null;
  if (shift) return isPlausibleShift(shift, located, name, source, mismatches[0]!);
  // 短的片假名词换一个首字多半是另一个词（シスター / ミスター / マスター），不是写错
  if (mismatches[0] === 0 && name.length <= SHORT_KATAKANA_NAME_LENGTH && isAllKatakana(name)) {
    return false;
  }
  if (replacesWholeSideOfNo(name, mismatches)) return false;
  for (const at of mismatches) {
    const actual = candidate[at]!;
    if (HIRAGANA_CHAR.test(actual) && !HIRAGANA_CHAR.test(name[at]!)) return false;
    const outside =
      at === 0
        ? source[located.start - 1]
        : at === name.length - 1
          ? source[located.start + candidate.length]
          : undefined;
    if (isKanjiChar(actual) && isKanjiChar(outside)) return false;
    if (isKatakanaChar(actual) && isKatakanaChar(outside)) return false;
  }
  return true;
}

/**
 * 「AのB」式的名称里，差的字是不是正好占满「の」的一侧：「分身の俺」「分身の技」之于「分身の術」
 * 是「分身」加另一个名词，不是写错了字。一侧只有部分字不同（騎士団 / 騎土団）时仍可能是错字。
 */
function replacesWholeSideOfNo(name: string, mismatches: readonly number[]): boolean {
  const joint = name.indexOf('の');
  if (joint <= 0 || joint >= name.length - 1) return false;
  const differs = new Set(mismatches);
  const sideReplaced = (from: number, to: number): boolean => {
    for (let index = from; index < to; index++) {
      if (!differs.has(index)) return false;
    }
    return true;
  };
  const onLeft = mismatches.every((index) => index < joint);
  const onRight = mismatches.every((index) => index > joint);
  return (onLeft && sideReplaced(0, joint)) || (onRight && sideReplaced(joint + 1, name.length));
}

/**
 * 近似写法在原文里实际占的那一段。片段默认与名称等长；原文多一个字或少一个字时，
 * 实际的写法比名称长一位或短一位。
 */
function actualVariantSpan(
  located: { text: string; start: number },
  name: string,
  source: string,
): { text: string; start: number } {
  const candidate = located.text;
  if (candidate.length !== name.length) return located;
  const mismatches = Array.from({ length: name.length }, (_, index) => index).filter(
    (index) => candidate[index] !== name[index],
  );
  // 只差一个字是换了字，不是错位
  if (mismatches.length < 2) return located;
  const shift = shiftedVariantKind(candidate, name, mismatches[0]!);
  if (shift === 'missing') return { text: candidate.slice(0, -1), start: located.start };
  if (shift === 'extra') {
    return {
      text: source.slice(located.start, located.start + name.length + 1),
      start: located.start,
    };
  }
  return located;
}

/** 常见的日文敬称后缀；长的排在前面，保证「ちゃん」不会被当成别的后缀 */
const HONORIFIC_SUFFIXES = [
  'ちゃん',
  'さん',
  'くん',
  'さま',
  'たん',
  '先生',
  '先輩',
  '様',
  '君',
  '殿',
  '氏',
] as const;

/** 名字不足这个长度时，前面紧挨着汉字的不算同一个人（「俳優さん」不是「優さん」） */
const SHORT_STEM_LENGTH = 3;

function splitHonorific(name: string): { stem: string; honorific: string } | null {
  for (const honorific of HONORIFIC_SUFFIXES) {
    if (name.length > honorific.length && name.endsWith(honorific)) {
      return { stem: name.slice(0, -honorific.length), honorific };
    }
  }
  return null;
}

/**
 * 别名是「名字 + 敬称」时，原文里同一个名字配另一种敬称（優ちゃん → 優さん）
 * 也是在叫这个人。返回原文里的写法，找不到时返回 null。
 */
function findHonorificVariant(
  text: string,
  split: { stem: string; honorific: string },
): string | null {
  for (const honorific of HONORIFIC_SUFFIXES) {
    if (honorific === split.honorific) continue;
    const variant = split.stem + honorific;
    for (let at = text.indexOf(variant); at !== -1; at = text.indexOf(variant, at + 1)) {
      const isShortStem = Array.from(split.stem).length < SHORT_STEM_LENGTH;
      if (isShortStem && isKanjiChar(text[at - 1])) continue;
      return variant;
    }
  }
  return null;
}

function collectKnownNames(
  terms: readonly Terminology[],
  characters: readonly CharacterSetting[],
): Set<string> {
  const names = new Set<string>();
  const add = (name: string | undefined): void => {
    const stripped = stripNameSeparators(name ?? '');
    if (stripped) names.add(stripped);
  };
  for (const term of terms) add(term.name);
  for (const character of characters) {
    add(character.name);
    // 姓、名单独出现也是已知写法
    for (const part of character.name.split(NEAR_MATCH_NAME_SEPARATORS)) add(part);
    for (const alias of character.aliases ?? []) add(alias.name);
  }
  return names;
}

/**
 * 那一段是否落在原文里某个已知名称的内部（含正好就是那个名称）：它已经被那个名称精确命中，
 * 是另一个词而不是错字（「アレキサンドライト」里的「アレキサンドラ」之于「アレクサンドラ」）。
 */
function isCoveredByKnownName(
  text: string,
  located: { text: string; start: number },
  knownNames: ReadonlySet<string>,
): boolean {
  const length = located.text.length;
  for (const known of knownNames) {
    if (known.length < length) continue;
    // 能把这一段整个包住的出现位置，起点最多比它早「长出来的那几个字」
    const slack = known.length - length;
    const window = text.slice(Math.max(0, located.start - slack), located.start + known.length);
    if (window.includes(known)) return true;
  }
  return false;
}

/**
 * 原文里有没有与这一个名称非常接近的写法；有则返回原文里的写法，没有返回 null。
 * @param honorifics 名称可能带敬称（角色的别名）：敬称不参与近似匹配，并识别换了敬称的称呼
 */
function findNearSpelling(
  text: string,
  name: string,
  fuse: Fuse<string>,
  knownNames: ReadonlySet<string>,
  honorifics: boolean,
): string | null {
  const split = honorifics ? splitHonorific(name) : null;
  const honorificVariant = split && findHonorificVariant(text, split);
  if (honorificVariant) return honorificVariant;
  // 带敬称的名称只拿敬称前面的部分去比：否则「優ちゃん」会因为敬称相同而像「央ちゃん」
  const target = split ? split.stem : name;
  if (Array.from(target).length < NEAR_MATCH_MIN_LENGTH) return null;
  const hit = fuse.search(target, { limit: 1 })[0];
  const located = hit && locateNearText(text, target, hit.matches?.[0]?.indices ?? []);
  if (!located) return null;
  // 不像是写错了字，或那一段属于另一个已知名称（是另一个词，不是错字）：不算
  if (!isPlausibleVariant(located, target, text)) return null;
  // 少一个字的写法要按它实际占的那一段看：「アリアが」里的「アリア」本身可能就是另一个名称
  if (isCoveredByKnownName(text, actualVariantSpan(located, target, text), knownNames)) {
    return null;
  }
  return located.text;
}

function findNearMatches<T>(
  text: string,
  entries: ReadonlyArray<{ item: T; names: readonly string[] }>,
  knownNames: ReadonlySet<string>,
  /** 名称可能带敬称（角色的别名）：敬称不参与近似匹配，并识别换了敬称的称呼 */
  options: { honorifics?: boolean } = {},
): NearNameMatch<T>[] {
  if (!text || entries.length === 0) return [];
  // 把整段文本当作唯一的文档，逐个名称做近似子串搜索
  const fuse = new Fuse([text], {
    includeScore: true,
    includeMatches: true,
    ignoreLocation: true,
    threshold: FUZZY_MATCH_THRESHOLD,
  });
  const matches: NearNameMatch<T>[] = [];
  for (const { item, names } of entries) {
    const candidates = names.map(stripNameSeparators).filter((name) => name.length > 0);
    // 任一写法已经原样出现：精确匹配会处理，这里不重复报告
    if (candidates.some((name) => text.includes(name))) continue;
    // 同一个条目只报告一次：取第一个有近似写法的名称
    for (const name of candidates) {
      const matchedText = findNearSpelling(
        text,
        name,
        fuse,
        knownNames,
        options.honorifics === true,
      );
      if (matchedText === null) continue;
      matches.push({ item, name, matchedText });
      break;
    }
  }
  return matches;
}

/**
 * 找出原文里「写法与术语名非常接近」的术语：原文的错字、同音异写（如 聖→性）会让
 * 精确匹配漏掉本该用上的术语。结果只是「可能相关」，由使用方自行判断。
 * @param characters 同一本书的角色，用来排除「那一处其实是某个角色名」的情况
 */
export function findNearTermsInText(
  text: string,
  terms: readonly Terminology[],
  characters: readonly CharacterSetting[] = [],
): NearNameMatch<Terminology>[] {
  // 精确匹配能认出的（含注音写法）不再作为近似匹配重复报告
  const exactIds = new Set(findUniqueTermsInText(text, [...terms]).map((term) => term.id));
  return findNearMatches(
    text,
    terms
      .filter((term) => !exactIds.has(term.id))
      .map((term) => ({ item: term, names: [term.name] })),
    collectKnownNames(terms, characters),
  );
}

/**
 * 找出原文里「写法与角色全名或别名非常接近」的角色。姓、名单独出现的情况由精确匹配负责。
 * @param terms 同一本书的术语，用来排除「那一处其实是某个术语」的情况
 */
export function findNearCharactersInText(
  text: string,
  characters: readonly CharacterSetting[],
  terms: readonly Terminology[] = [],
): NearNameMatch<CharacterSetting>[] {
  // 精确匹配能认出的（含姓、名单独出现与带分隔符的全名）不再作为近似匹配重复报告
  const exactIds = new Set(
    findUniqueCharactersInText(text, [...characters]).map((character) => character.id),
  );
  return findNearMatches(
    text,
    characters
      .filter((character) => !exactIds.has(character.id))
      .map((character) => ({
        item: character,
        names: [character.name, ...(character.aliases ?? []).map((alias) => alias.name)],
      })),
    collectKnownNames(terms, characters),
    { honorifics: true },
  );
}
