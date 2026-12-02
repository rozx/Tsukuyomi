import type { ActionInfo } from './types';
import type { Translation } from 'src/models/novel';
import {
  restoreTranslationVersions,
  type TranslationRestoreRow,
} from 'src/services/agent-base/translation/translation-versions';

/** 从一条操作记录里读出要恢复的段落与版本（批量替换是多段，单段修改是一段） */
function rowsForAction(action: ActionInfo): TranslationRestoreRow[] {
  if ('tool_name' in action.data && action.data.tool_name === 'batch_replace_translations') {
    const previous = action.previousData as {
      replaced_paragraphs: Array<{
        paragraph_id: string;
        chapter_id: string;
        original_text?: string;
        old_selected_translation_id?: string;
        old_translations: Translation[];
      }>;
    };
    return previous.replaced_paragraphs.map((row) => ({
      paragraphId: row.paragraph_id,
      chapterId: row.chapter_id,
      originalText: row.original_text,
      translations: row.old_translations,
      selectedId: row.old_selected_translation_id,
    }));
  }
  const data = action.data as { paragraph_id: string; chapter_id?: string; original_text?: string };
  return [
    {
      paragraphId: data.paragraph_id,
      chapterId: data.chapter_id,
      originalText: data.original_text,
      translations: [action.previousData as Translation],
    },
  ];
}

/**
 * 按原操作书籍与语言恢复修改的版本；其他语言、范围外正文与最新目标保持不动。
 * 这里只从操作记录里读出书、语言与要恢复的版本，恢复本身在基底（agent-base/translation/translation-versions）。
 */
export async function restoreTranslationAction(
  action: ActionInfo,
  fallbackBookId: string,
): Promise<void> {
  const bookId = action.execution?.bookId ?? fallbackBookId;
  if (!bookId) return;
  const rows = rowsForAction(action);
  const language =
    action.execution?.languages.targetLanguage ?? rows[0]?.translations[0]?.language ?? 'zh-CN';
  await restoreTranslationVersions(bookId, language, rows);
}
