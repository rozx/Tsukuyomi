import { agentText, translateText } from 'src/i18n/translate';
import type { AppLocale } from 'src/models/locale';
import type { ChapterOpening } from 'src/services/agent-base/chunk/chunk-briefing';
import { REPEAT_LOOKBACK_CHAPTERS } from 'src/services/agent-base/chunk/repeated-passages';

/**
 * 指南基底 · 翻译参考各项「是什么、怎么用」的说明，只写一份：站内翻译把它当作提示词里各小节的标题，
 * 外部 Agent 的指南用它解释翻译块里对应的字段。改说明时改 i18n 的 aiWorkflow.context，两边一起变。
 */

/** 开译一章的参考：ChapterOpening 每加一项都必须在这里登记说明（类型检查保证） */
const OPENING_NOTE_KEYS = {
  recentTitles: 'aiWorkflow.context.recentTitles',
  similarTitles: 'aiWorkflow.context.similarTitles',
  previousTail: 'aiWorkflow.context.previousTail',
  styleHints: 'aiWorkflow.context.styleHints',
} as const satisfies Record<keyof ChapterOpening, string>;

/** 翻译一块的参考里需要说明的项 */
const CHUNK_NOTE_KEYS = {
  ambiguousCharacters: 'aiWorkflow.context.ambiguousCharacters',
  possibleTerms: 'aiWorkflow.context.possibleTerms',
  possibleCharacters: 'aiWorkflow.context.possibleCharacters',
  repeatedPassages: 'aiWorkflow.context.repeatedPassages',
} as const;

const NOTE_KEYS = { ...OPENING_NOTE_KEYS, ...CHUNK_NOTE_KEYS };

export type ChunkReferenceId = keyof typeof NOTE_KEYS;

export const CHUNK_REFERENCE_IDS = Object.keys(NOTE_KEYS) as ChunkReferenceId[];

/**
 * 某一项参考的说明。
 * @param locale 界面语言（外部指南按用户的语言给）；省略时是给模型读的简中
 */
export function chunkReferenceNote(id: ChunkReferenceId, locale?: AppLocale): string {
  const values = { chapters: REPEAT_LOOKBACK_CHAPTERS };
  return locale ? translateText(locale, NOTE_KEYS[id], values) : agentText(NOTE_KEYS[id], values);
}
