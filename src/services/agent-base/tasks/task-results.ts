import type { AppLocale } from 'src/models/locale';
import type { Paragraph, ScoreBreakdown } from 'src/models/novel';
import type { ParagraphTranslationEdit } from 'src/services/localization/paragraph-edit';
import { generateShortId } from 'src/utils/id-generator';
import { saveParagraphTranslations } from '../translation/translation-write';

/**
 * 基底 · 任务结果的写入：站内翻译 / 润色 / 校对任务（整章与单段）交回的一批段落译文。
 * 写入经由 translation-write 的 saveParagraphTranslations，与工具写译文是同一条路径：
 * 写进章节并刷新书库（这一章的正文保持已载入）。
 */

/** 任务交回的一个段落的译文 */
export interface TaskParagraphResult {
  id: string;
  translation: string;
  /** 翻译这一段时带给模型的记忆 */
  referencedMemories?: string[];
  /** 这些记忆的打分明细（记忆 ID → 明细） */
  memoryScoreBreakdown?: Record<string, ScoreBreakdown>;
}

export interface TaskParagraphResultsInput {
  bookId: string;
  chapterId: string;
  /** 任务开始时定下的目标语言（执行期间书的目标语言被改掉也按它写） */
  language: AppLocale;
  /** 新版本记在哪个模型名下 */
  modelId: string;
  /** 任务开始时取到的段落：原文以它为准，写入时用来确认段落没有变 */
  sourceParagraphs: readonly Paragraph[];
  results: readonly TaskParagraphResult[];
}

/**
 * 把任务交回的一批译文各追加为段落的新版本并选用（旧版本保留；已有同样文字的版本时不重复保存）。
 * 结果里的段落不在这次执行的原文里时抛出 PARAGRAPH_OUTSIDE_EXECUTION，整批不写；
 * 段落的原文在执行期间变了时由写入抛出 PARAGRAPH_SOURCE_CHANGED。
 * @returns 写入之后这一章的全部段落
 */
export async function saveTaskParagraphResults(
  input: TaskParagraphResultsInput,
): Promise<Paragraph[]> {
  const { language, modelId } = input;
  const originals = new Map(
    input.sourceParagraphs.map((paragraph) => [paragraph.id, paragraph.text]),
  );
  const edits: ParagraphTranslationEdit[] = input.results.map((result) => {
    const originalText = originals.get(result.id);
    if (originalText === undefined) throw new Error('PARAGRAPH_OUTSIDE_EXECUTION');
    return {
      type: 'append',
      paragraphId: result.id,
      originalText,
      translation: {
        id: generateShortId(),
        translation: result.translation,
        language,
        aiModelId: modelId,
        ...(result.referencedMemories ? { referencedMemories: result.referencedMemories } : {}),
        ...(result.memoryScoreBreakdown
          ? { memoryScoreBreakdown: result.memoryScoreBreakdown }
          : {}),
      },
    };
  });
  return saveParagraphTranslations(input.bookId, input.chapterId, language, edits);
}
