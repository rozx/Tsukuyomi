import type { Paragraph } from 'src/models/novel';
import type { AppLocale } from 'src/models/locale';
import {
  saveTaskParagraphResults,
  type TaskParagraphResult,
} from 'src/services/agent-base/task-results';

/**
 * 任务执行的宿主（任务队列、阅读页）保存一批段落结果的入口：原文与语言来自执行快照，
 * 写入由基底的 saveTaskParagraphResults 在最新正文上提交并刷新书库。
 */
export function saveLanguageParagraphResults(
  bookId: string,
  chapterId: string,
  language: AppLocale,
  aiModelId: string,
  sourceParagraphs: readonly Paragraph[],
  results: readonly TaskParagraphResult[],
): Promise<Paragraph[]> {
  return saveTaskParagraphResults({
    bookId,
    chapterId,
    language,
    modelId: aiModelId,
    sourceParagraphs,
    results,
  });
}
