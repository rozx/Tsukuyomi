import type { AppLocale } from 'src/models/locale';
import type { Chapter, Novel, Paragraph } from 'src/models/novel';
import {
  collectChunkEntities,
  collectPreviousChapterTail,
  collectTitleReferences,
  listChaptersBefore,
  type ChapterTitleRef,
  type ChunkEntities,
  type PreviousChapterTail,
} from './chunk-context';
import { findRepeatedPassages, type RepeatedPassage } from './repeated-passages';
import { collectTranslationStyleHints, type TranslationStyleHints } from './translation-style';

/**
 * 翻译基底：「开译一章」「翻译一块」各需要哪些参考，只在这里定义一次。
 *
 * 站内的翻译 / 润色 / 校对任务（ai/tasks/utils/context-builder）与外部 Agent 的翻译块
 * （agent-mcp/tools/translation）都从这两个入口取数据，各自只负责把结果呈现成自己的格式
 * （站内是提示词里的文字，外部是 JSON）。要加、改、去掉一项参考时改这里，两边一起变；
 * 每一项「是什么、怎么用」的说明在 chunk-reference-notes，同样两边共用。
 *
 * 提交译文时的机械校验是另一个入口：translation-checks 的 reviewChapterSubmission。
 */

/** 开译一章时给一次的参考 */
export interface ChapterOpening {
  /** 最近几章的已译标题：新标题的格式与它们一致 */
  recentTitles: ChapterTitleRef[];
  /** 本章标题是最近几章里没有的形式时，之前同一形式的已译标题 */
  similarTitles: ChapterTitleRef[];
  /** 上一章末尾的已译段落：语气、标点习惯与章末固定用语由此延续 */
  previousTail: PreviousChapterTail | null;
  /** 前文译文的标点与格式习惯；样本不足时为 null */
  styleHints: TranslationStyleHints | null;
}

export type ChapterOpeningPart = 'titles' | 'previousTail' | 'styleHints';

export interface ChapterOpeningInput {
  book: Pick<Novel, 'volumes'>;
  chapter: Chapter;
  /** 本章的全部段落：已有的译文计入标点习惯的样本 */
  chapterParagraphs: readonly Paragraph[];
  language: AppLocale;
  /** 上一章末尾带多少段 */
  tailCount: number;
  /** 最近的标题带多少条；省略时用默认值 */
  recentTitleCount?: number;
  /**
   * 不需要的部分（不读取也不计算）：外部 Agent 的续块不重复给标题与标点统计，
   * 本章已经有前文可以衔接时不给上一章末尾。
   */
  skip?: readonly ChapterOpeningPart[];
}

export async function collectChapterOpening(input: ChapterOpeningInput): Promise<ChapterOpening> {
  const { book, chapter, language } = input;
  const wants = (part: ChapterOpeningPart): boolean => !input.skip?.includes(part);
  const previous = listChaptersBefore(book, chapter.id);
  const titles = wants('titles')
    ? collectTitleReferences(book, chapter, language, input.recentTitleCount)
    : { recent: [], similar: [] };
  return {
    recentTitles: titles.recent,
    similarTitles: titles.similar,
    previousTail: wants('previousTail')
      ? await collectPreviousChapterTail(previous.at(-1), input.tailCount, language)
      : null,
    styleHints: wants('styleHints')
      ? await collectTranslationStyleHints(input.chapterParagraphs, previous, language)
      : null,
  };
}

/** 翻译一块时给的参考 */
export interface ChunkBriefing {
  /** 这一块命中的术语与角色、写法接近的条目，以及只靠共用写法带出的角色 */
  entities: ChunkEntities;
  /** 这一块里与前文同文的段落和当时的译法 */
  repeatedPassages: RepeatedPassage[];
}

export interface ChunkBriefingInput {
  book: Pick<Novel, 'volumes' | 'terminologies' | 'characterSettings'>;
  language: AppLocale;
  /** 用来匹配术语与角色的这一块原文 */
  chunkText: string;
  /** 这一块在哪一章、是哪些段落；不知道时不找与前文同文的段落 */
  location?: {
    chapter: Chapter;
    chapterParagraphs: readonly Paragraph[];
    /** 这一块的段落（章节里的原对象或同 ID 的段落，按阅读顺序） */
    targets: readonly Paragraph[];
  };
}

export async function collectChunkBriefing(input: ChunkBriefingInput): Promise<ChunkBriefing> {
  const { book, language, location } = input;
  return {
    entities: collectChunkEntities(book, input.chunkText),
    repeatedPassages: location ? await findRepeatedPassagesFor(book, language, location) : [],
  };
}

/** 本块第一段在章节里的位置；找不到时按章首算（不拿本章的段落当前文） */
function firstTargetIndex(location: NonNullable<ChunkBriefingInput['location']>): number {
  const firstId = location.targets[0]?.id;
  const index = location.chapterParagraphs.findIndex((paragraph) => paragraph.id === firstId);
  return Math.max(0, index);
}

function findRepeatedPassagesFor(
  book: Pick<Novel, 'volumes'>,
  language: AppLocale,
  location: NonNullable<ChunkBriefingInput['location']>,
): Promise<RepeatedPassage[]> {
  if (location.targets.length === 0) return Promise.resolve([]);
  return findRepeatedPassages({
    targets: location.targets,
    currentChapter: location.chapter,
    currentParagraphs: location.chapterParagraphs,
    beforeIndex: firstTargetIndex(location),
    previousChapters: listChaptersBefore(book, location.chapter.id),
    language,
  });
}
